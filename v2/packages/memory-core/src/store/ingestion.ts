// Ingestion completeness audit and versioned self-healing reconciler.
// Strictly content-free aggregates and bounded, idempotent SQL transitions.

import { classifyJunkFilePath, classifyJunkFilename } from '../connectors/ingest-filter.ts';
import type {
  IngestionAuditReport,
  IngestionParkedBucket,
  IngestionReasonBucket,
  IngestionReconcileState,
  IngestionSourceSummary,
  PruneFilteredItemsInput,
  PruneFilteredItemsResult,
  ReconcileIngestionInput,
  ReconcileIngestionResult,
  StoreJournalState,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_SECRET,
  RECOVERABLE_EXTRACT_ERROR_CODES,
  RECOVERABLE_WORK_FAILURE_CODES,
  assertMintedReadScope,
  type ExtractErrorCode,
  type MediaKind,
  type ReadScope,
  type WorkFailureCode,
  type WorkStage,
} from '../types.ts';
import { walkKeysetPages, type SqliteDatabase, type SqlParam } from './driver.ts';
import { placeholders } from './filters.ts';
import { parseItemOriginal, parseJsonObject } from './helpers.ts';
import { runWriteTx } from './write-path.ts';

export const INGESTION_RECONCILER_VERSION = 2;
const MAX_AUTO_REQUEUE_PER_VERSION = 3; // number-ok: bounded automatic unpark retries per extractor_version
const AUDIT_BUCKET_MAX_ROWS = 2_000; // number-ok: bounded aggregate bucket cap for doctor --ingestion

const RESTRICTED_FOLDERS_CTE = `
WITH RECURSIVE restricted_folders(id) AS (
  SELECT id FROM folders WHERE sync_mode IN ('names_only', 'skip')
  UNION ALL
  SELECT c.id FROM folders c JOIN restricted_folders r ON c.parent_folder_id = r.id
  WHERE c.sync_mode IS NULL
)
`;

function loadRestrictedFolderSet(db: SqliteDatabase, limits: Limits): Set<string> {
  const rows = db
    .prepare(
      `${RESTRICTED_FOLDERS_CTE} SELECT id FROM restricted_folders LIMIT ?`,
      'ing_restricted_folders',
    )
    .all<{ id: string }>(limits.STORE_PAGE_ROWS * 16, limits.STORE_PAGE_ROWS * 16); // number-ok: bounded folder tree cap
  return new Set(rows.map((r) => r.id));
}

function itemHasRestrictedFolder(
  db: SqliteDatabase,
  itemId: string,
  restrictedFolders: ReadonlySet<string>,
): boolean {
  if (restrictedFolders.size === 0) return false;
  const rows = db
    .prepare('SELECT folder_id FROM item_folders WHERE item_id = ? LIMIT 64', 'ing_item_folders')
    .all<{ folder_id: string }>(64, itemId);
  for (const r of rows) {
    if (restrictedFolders.has(r.folder_id)) return true;
  }
  return false;
}

function readReconcileState(db: SqliteDatabase): IngestionReconcileState {
  const row = db
    .prepare(
      'SELECT extractor_version, reconciler_version, last_reconciled_at, last_summary_json FROM ingestion_reconcile_state WHERE id = 1',
      'ing_state_get',
    )
    .get<{
      extractor_version: string;
      reconciler_version: number;
      last_reconciled_at: number | null;
      last_summary_json: string;
    }>();
  if (!row) {
    return {
      extractor_version: '',
      reconciler_version: 0,
      last_reconciled_at: null,
      last_summary: null,
    };
  }
  let parsedSummary: ReconcileIngestionResult | null = null;
  if (row.last_summary_json && row.last_summary_json !== '{}') {
    try {
      const obj = JSON.parse(row.last_summary_json) as Partial<ReconcileIngestionResult>;
      if (typeof obj.extractor_version === 'string' && typeof obj.reconciled_at === 'number') {
        parsedSummary = obj as ReconcileIngestionResult;
      }
    } catch {
      parsedSummary = null;
    }
  }
  return {
    extractor_version: row.extractor_version,
    reconciler_version: Number(row.reconciler_version),
    last_reconciled_at: row.last_reconciled_at === null ? null : Number(row.last_reconciled_at),
    last_summary: parsedSummary,
  };
}

function classifyNoOriginalSkipReason(
  mediaKind: MediaKind,
  metadataJson: string,
  maxExtractBytes: number,
): ExtractErrorCode {
  if (!metadataJson || metadataJson === '{}') return 'migrated_unextracted';
  const meta = parseJsonObject(metadataJson);
  if (meta.too_large === true) return 'too_large';
  if (typeof meta.size_bytes === 'number' && meta.size_bytes > maxExtractBytes) return 'too_large';
  if (mediaKind === 'video' || typeof meta.content_skipped === 'string') return 'unsupported';
  return 'no_file';
}

function capabilityReadyForMedia(mediaKind: MediaKind, input: ReconcileIngestionInput): boolean {
  if (mediaKind === 'audio') return input.sandbox_available && input.transcribe_available;
  if (mediaKind === 'image') return input.sandbox_available && input.see_available;
  return input.sandbox_available;
}

export function readIngestionAudit(
  db: SqliteDatabase,
  limits: Limits,
  scope: ReadScope,
): IngestionAuditReport {
  assertMintedReadScope(scope);

  const sourceRows = db
    .prepare(
      `SELECT
         i.source,
         COUNT(*) AS total,
         SUM(CASE WHEN i.extract_status = 'ready' THEN 1 ELSE 0 END) AS ready,
         SUM(CASE WHEN i.extract_status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN i.extract_status = 'skipped' THEN 1 ELSE 0 END) AS skipped,
         SUM(CASE WHEN i.extract_status = 'failed' THEN 1 ELSE 0 END) AS failed
       FROM items i
       WHERE i.status = 'live' AND i.tier != ?
       GROUP BY i.source
       ORDER BY total DESC, i.source ASC
       LIMIT ?`,
      'ing_audit_by_src',
    )
    .all<{
      source: string;
      total: number;
      ready: number;
      pending: number;
      skipped: number;
      failed: number;
    }>(AUDIT_BUCKET_MAX_ROWS, LEVEL_SECRET, AUDIT_BUCKET_MAX_ROWS);

  const parkedBySourceRows = db
    .prepare(
      `SELECT i.source, COUNT(*) AS cnt
       FROM work_failures wf
       JOIN items i ON i.id = wf.item_id
       WHERE wf.parked = 1 AND i.status = 'live' AND i.tier != ?
       GROUP BY i.source
       LIMIT ?`,
      'ing_audit_parked_src',
    )
    .all<{ source: string; cnt: number }>(
      AUDIT_BUCKET_MAX_ROWS,
      LEVEL_SECRET,
      AUDIT_BUCKET_MAX_ROWS,
    );
  const parkedBySource = new Map(parkedBySourceRows.map((r) => [r.source, Number(r.cnt)]));

  let totalLive = 0;
  let ready = 0;
  let pending = 0;
  let skipped = 0;
  let failed = 0;
  const bySource: IngestionSourceSummary[] = sourceRows.map((r) => {
    const t = Number(r.total);
    const rd = Number(r.ready);
    const pd = Number(r.pending);
    const sk = Number(r.skipped);
    const fl = Number(r.failed);
    totalLive += t;
    ready += rd;
    pending += pd;
    skipped += sk;
    failed += fl;
    return {
      source: r.source,
      total: t,
      ready: rd,
      pending: pd,
      skipped: sk,
      failed: fl,
      parked: parkedBySource.get(r.source) ?? 0,
    };
  });

  const silentRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM items
       WHERE status = 'live' AND tier != ? AND extract_status = 'skipped' AND extract_error IS NULL`,
      'ing_audit_silent',
    )
    .get<{ cnt: number }>(LEVEL_SECRET);
  const silentSkipCount = Number(silentRow?.cnt ?? 0);

  const unexplainedSkipOrigRow = db
    .prepare(
      `${RESTRICTED_FOLDERS_CTE}
       SELECT COUNT(*) AS cnt FROM items i
       WHERE i.status = 'live' AND i.tier != ?
         AND i.extract_status = 'skipped'
         AND i.original IS NOT NULL
         AND (i.extract_error IS NULL OR i.extract_error NOT IN ('names_only', 'unsupported', 'too_large', 'empty'))
         AND NOT EXISTS (
           SELECT 1 FROM item_folders ifd
           JOIN restricted_folders rf ON rf.id = ifd.folder_id
           WHERE ifd.item_id = i.id
         )`,
      'ing_audit_skip_orig',
    )
    .get<{ cnt: number }>(LEVEL_SECRET);
  const skippedWithOriginalUnexplained = Number(unexplainedSkipOrigRow?.cnt ?? 0);

  const recoverableFailedRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM items
       WHERE status = 'live' AND tier != ?
         AND extract_status = 'failed'
         AND original IS NOT NULL`,
      'ing_audit_rec_fail',
    )
    .get<{ cnt: number }>(LEVEL_SECRET);
  const recoverableFailedCount = Number(recoverableFailedRow?.cnt ?? 0);

  const skipReasonRows = db
    .prepare(
      `SELECT
         i.extract_error AS reason,
         i.source,
         i.media_kind,
         CASE WHEN i.original IS NOT NULL THEN 1 ELSE 0 END AS has_orig,
         COUNT(*) AS cnt
       FROM items i
       WHERE i.status = 'live' AND i.tier != ? AND i.extract_status = 'skipped'
       GROUP BY i.extract_error, i.source, i.media_kind, has_orig
       ORDER BY cnt DESC, i.source ASC
       LIMIT ?`,
      'ing_audit_skip_reasons',
    )
    .all<{
      reason: string | null;
      source: string;
      media_kind: MediaKind;
      has_orig: number;
      cnt: number;
    }>(AUDIT_BUCKET_MAX_ROWS, LEVEL_SECRET, AUDIT_BUCKET_MAX_ROWS);

  const failureReasonRows = db
    .prepare(
      `SELECT
         i.extract_error AS reason,
         i.source,
         i.media_kind,
         CASE WHEN i.original IS NOT NULL THEN 1 ELSE 0 END AS has_orig,
         COUNT(*) AS cnt
       FROM items i
       WHERE i.status = 'live' AND i.tier != ? AND i.extract_status = 'failed'
       GROUP BY i.extract_error, i.source, i.media_kind, has_orig
       ORDER BY cnt DESC, i.source ASC
       LIMIT ?`,
      'ing_audit_fail_reasons',
    )
    .all<{
      reason: string | null;
      source: string;
      media_kind: MediaKind;
      has_orig: number;
      cnt: number;
    }>(AUDIT_BUCKET_MAX_ROWS, LEVEL_SECRET, AUDIT_BUCKET_MAX_ROWS);

  const parkedRows = db
    .prepare(
      `SELECT
         wf.stage,
         wf.last_error,
         i.source,
         i.media_kind,
         COUNT(*) AS cnt,
         MAX(wf.requeue_count) AS max_rq
       FROM work_failures wf
       JOIN items i ON i.id = wf.item_id
       WHERE wf.parked = 1 AND i.status = 'live' AND i.tier != ?
       GROUP BY wf.stage, wf.last_error, i.source, i.media_kind
       ORDER BY cnt DESC, wf.stage ASC
       LIMIT ?`,
      'ing_audit_parked',
    )
    .all<{
      stage: WorkStage;
      last_error: WorkFailureCode;
      source: string;
      media_kind: MediaKind;
      cnt: number;
      max_rq: number;
    }>(AUDIT_BUCKET_MAX_ROWS, LEVEL_SECRET, AUDIT_BUCKET_MAX_ROWS);

  const pendingNotOwedRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM items i
       WHERE i.status = 'live' AND i.tier != ? AND i.extract_status = 'pending'
         AND NOT EXISTS (
           SELECT 1 FROM work_owed w WHERE w.stage = 'extract' AND w.item_id = i.id
         )`,
      'ing_audit_pend_missing',
    )
    .get<{ cnt: number }>(LEVEL_SECRET);

  const owedNotPendingRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM work_owed w
       LEFT JOIN items i ON i.id = w.item_id
       WHERE w.stage = 'extract'
         AND (i.id IS NULL OR i.status != 'live' OR i.tier = ? OR i.extract_status != 'pending')`,
      'ing_audit_owed_stale',
    )
    .get<{ cnt: number }>(LEVEL_SECRET);

  const parkedFailureCount = parkedRows.reduce((sum, r) => sum + Number(r.cnt), 0);
  const mapReason = (r: {
    reason: string | null;
    source: string;
    media_kind: MediaKind;
    has_orig: number;
    cnt: number;
  }): IngestionReasonBucket => ({
    reason: r.reason,
    source: r.source,
    media_kind: r.media_kind,
    has_original: Number(r.has_orig) === 1,
    count: Number(r.cnt),
  });
  const parkedFailures: IngestionParkedBucket[] = parkedRows.map((r) => ({
    stage: r.stage,
    last_error: r.last_error,
    source: r.source,
    media_kind: r.media_kind,
    count: Number(r.cnt),
    max_requeue_count: Number(r.max_rq ?? 0),
  }));

  void limits;
  return {
    total_live_items: totalLive,
    by_status: { ready, pending, skipped, failed },
    accounting_balanced: ready + pending + skipped + failed === totalLive,
    silent_skip_count: silentSkipCount,
    skipped_with_original_unexplained_count: skippedWithOriginalUnexplained,
    recoverable_failed_count: recoverableFailedCount,
    parked_failure_count: parkedFailureCount,
    pending_not_in_work_owed: Number(pendingNotOwedRow?.cnt ?? 0),
    work_owed_not_pending: Number(owedNotPendingRow?.cnt ?? 0),
    by_source: bySource,
    skip_reasons: skipReasonRows.map(mapReason),
    failure_reasons: failureReasonRows.map(mapReason),
    parked_failures: parkedFailures,
    reconcile_state: readReconcileState(db),
  };
}

export function reconcileIngestionTx(
  db: SqliteDatabase,
  limits: Limits,
  input: ReconcileIngestionInput,
  readonly: boolean,
): ReconcileIngestionResult {
  if (readonly) throw new Error('Cannot reconcile ingestion on a read-only store');

  const prevState = readReconcileState(db);
  const versionChanged =
    prevState.extractor_version !== input.extractor_version ||
    prevState.reconciler_version < INGESTION_RECONCILER_VERSION;
  const pageSize = Math.max(1, limits.STORE_PAGE_ROWS);
  const restrictedFolders = loadRestrictedFolderSet(db, limits);
  const supportsOrig = (rawOriginal: string | null): boolean => {
    const orig = parseItemOriginal(rawOriginal);
    if (!orig) return false;
    if (!input.supports) return true;
    return input.supports(orig.mime_type, orig.filename);
  };

  let silentSkipsLabeledNamesOnly = 0;
  let silentSkipsRequeued = 0;
  let silentSkipsLabeledTyped = 0;
  let mismappedSkipsRequeued = 0;
  let sandboxFailuresRequeued = 0;
  let parkedUnparked = 0;
  let parkedSkippedUnsupported = 0;
  let versionUpgradeRequeued = 0;
  let workOwedRepaired = 0;

  // 1. Backfill silent skips (`extract_status = 'skipped' AND extract_error IS NULL`) in bounded batches.
  //    First label restricted-folder items in bulk chunks (zero trigger overhead since extract_status unchanged).
  if (restrictedFolders.size > 0) {
    const labelRestrictedStmt = db.prepare(
      `${RESTRICTED_FOLDERS_CTE}
       UPDATE items SET extract_error = 'names_only'
       WHERE id IN (
         SELECT i.id FROM items i
         WHERE i.status = 'live' AND i.tier != ?
           AND i.extract_status = 'skipped' AND i.extract_error IS NULL
           AND EXISTS (
             SELECT 1 FROM item_folders ifd
             JOIN restricted_folders rf ON rf.id = ifd.folder_id
             WHERE ifd.item_id = i.id
           )
         LIMIT ?
       )`,
      'ing_rec_names_only_batch',
    );
    for (;;) {
      const changed = db.transaction(
        () => labelRestrictedStmt.run(LEVEL_SECRET, pageSize).changes,
      )();
      silentSkipsLabeledNamesOnly += changed;
      if (changed < pageSize) break;
    }
  }

  // Remaining silent skips (not in restricted folders): classify or re-queue if eligible original exists.
  const selectSilentStmt = db.prepare(
    `SELECT id, media_kind, body_text, original, metadata_json
     FROM items
     WHERE status = 'live' AND tier != ?
       AND extract_status = 'skipped' AND extract_error IS NULL
     LIMIT ?`,
    'ing_rec_silent_page',
  );
  const setSkipErrStmt = db.prepare(
    'UPDATE items SET extract_error = ? WHERE id = ?',
    'ing_rec_set_skip_err',
  );
  const requeueItemStmt = db.prepare(
    `UPDATE items SET extract_status = 'pending', extract_error = NULL, updated_at = ?
     WHERE id = ?`,
    'ing_rec_requeue_item',
  );
  const deleteExtractWfStmt = db.prepare(
    "DELETE FROM work_failures WHERE item_id = ? AND stage = 'extract'",
    'ing_rec_del_wf',
  );

  for (;;) {
    const batch = selectSilentStmt.all<{
      id: string;
      media_kind: MediaKind;
      body_text: string | null;
      original: string | null;
      metadata_json: string;
    }>(pageSize, LEVEL_SECRET, pageSize);
    if (batch.length === 0) break;
    db.transaction(() => {
      for (const row of batch) {
        if (row.body_text === null && row.original !== null) {
          if (supportsOrig(row.original)) {
            requeueItemStmt.run(input.now_ms, row.id);
            deleteExtractWfStmt.run(row.id);
            silentSkipsRequeued += 1;
          } else {
            setSkipErrStmt.run('unsupported', row.id);
            silentSkipsLabeledTyped += 1;
          }
        } else if (row.body_text !== null) {
          setSkipErrStmt.run('empty', row.id);
          silentSkipsLabeledTyped += 1;
        } else {
          const reason = classifyNoOriginalSkipReason(
            row.media_kind,
            row.metadata_json,
            limits.EXTRACT_MAX_FILE_BYTES,
          );
          setSkipErrStmt.run(reason, row.id);
          silentSkipsLabeledTyped += 1;
        }
      }
    })();
    if (batch.length < pageSize) break;
  }

  // 2. Heal mis-mapped `extract_status = 'skipped' AND extract_error = 'failed'` (old toExtractErrorCode bug).
  const selectMismappedStmt = db.prepare(
    `SELECT id, original
     FROM items
     WHERE status = 'live' AND tier != ?
       AND extract_status = 'skipped' AND extract_error = 'failed'
       AND original IS NOT NULL
     LIMIT ?`,
    'ing_rec_mismapped',
  );
  for (;;) {
    const batch = selectMismappedStmt.all<{ id: string; original: string | null }>(
      pageSize,
      LEVEL_SECRET,
      pageSize,
    );
    if (batch.length === 0) break;
    db.transaction(() => {
      for (const row of batch) {
        if (itemHasRestrictedFolder(db, row.id, restrictedFolders)) {
          setSkipErrStmt.run('names_only', row.id);
        } else if (supportsOrig(row.original)) {
          requeueItemStmt.run(input.now_ms, row.id);
          deleteExtractWfStmt.run(row.id);
          mismappedSkipsRequeued += 1;
        } else {
          setSkipErrStmt.run('unsupported', row.id);
        }
      }
    })();
    if (batch.length < pageSize) break;
  }

  // 3. Heal recovered `sandbox_unavailable` failures whenever sandbox is healthy.
  if (input.sandbox_available) {
    const selectSandboxStmt = db.prepare(
      `SELECT id, original FROM items
       WHERE status = 'live' AND tier != ?
         AND extract_status = 'failed' AND extract_error = 'sandbox_unavailable'
         AND original IS NOT NULL
       LIMIT ?`,
      'ing_rec_sandbox_fail',
    );
    for (;;) {
      const batch = selectSandboxStmt.all<{ id: string; original: string | null }>(
        pageSize,
        LEVEL_SECRET,
        pageSize,
      );
      if (batch.length === 0) break;
      db.transaction(() => {
        for (const row of batch) {
          if (itemHasRestrictedFolder(db, row.id, restrictedFolders)) {
            db.prepare(
              `UPDATE items SET extract_status = 'skipped', extract_error = 'names_only', updated_at = ?
               WHERE id = ?`,
              'ing_rec_sbx_no',
            ).run(input.now_ms, row.id);
            deleteExtractWfStmt.run(row.id);
          } else {
            requeueItemStmt.run(input.now_ms, row.id);
            deleteExtractWfStmt.run(row.id);
            sandboxFailuresRequeued += 1;
          }
        }
      })();
      if (batch.length < pageSize) break;
    }
  }

  // 4. Heal parked transient `work_failures` (stage = 'extract') with bounded requeue count per version.
  const parkedRows = db
    .prepare(
      `SELECT wf.item_id, wf.last_error, wf.requeue_count, wf.last_reconciled_version,
              i.media_kind, i.original
       FROM work_failures wf
       JOIN items i ON i.id = wf.item_id
       WHERE wf.stage = 'extract' AND wf.parked = 1
         AND i.status = 'live' AND i.tier != ? AND i.extract_status = 'pending'
       LIMIT ?`,
      'ing_rec_parked_ext',
    )
    .all<{
      item_id: string;
      last_error: WorkFailureCode;
      requeue_count: number;
      last_reconciled_version: string | null;
      media_kind: MediaKind;
      original: string | null;
    }>(pageSize, LEVEL_SECRET, pageSize);

  if (parkedRows.length > 0) {
    const unparkWfStmt = db.prepare(
      `UPDATE work_failures
       SET parked = 0, attempts = 0, next_attempt_at = 0,
           requeue_count = ?, last_reconciled_version = ?
       WHERE item_id = ? AND stage = 'extract'`,
      'ing_rec_unpark_wf',
    );
    const skipUnsupportedStmt = db.prepare(
      `UPDATE items SET extract_status = 'skipped', extract_error = 'unsupported', updated_at = ?
       WHERE id = ?`,
      'ing_rec_park_unsup',
    );
    db.transaction(() => {
      for (const row of parkedRows) {
        if (itemHasRestrictedFolder(db, row.item_id, restrictedFolders)) {
          db.prepare(
            `UPDATE items SET extract_status = 'skipped', extract_error = 'names_only', updated_at = ?
             WHERE id = ?`,
            'ing_rec_park_no',
          ).run(input.now_ms, row.item_id);
          deleteExtractWfStmt.run(row.item_id);
          continue;
        }
        if (input.supports && row.original !== null && !supportsOrig(row.original)) {
          skipUnsupportedStmt.run(input.now_ms, row.item_id);
          deleteExtractWfStmt.run(row.item_id);
          parkedSkippedUnsupported += 1;
          continue;
        }
        if (!RECOVERABLE_WORK_FAILURE_CODES.has(row.last_error)) continue;
        if (!capabilityReadyForMedia(row.media_kind, input)) continue;
        const effectiveCount =
          row.last_reconciled_version === input.extractor_version ? Number(row.requeue_count) : 0;
        if (!input.force && effectiveCount >= MAX_AUTO_REQUEUE_PER_VERSION) continue;
        unparkWfStmt.run(effectiveCount + 1, input.extractor_version, row.item_id);
        parkedUnparked += 1;
      }
    })();
  }

  // 4b. Unpark transient `judge` / `embed` work_failures bounded by MAX_AUTO_REQUEUE_PER_VERSION.
  const parkedDownstream = db
    .prepare(
      `SELECT wf.item_id, wf.stage, wf.last_error, wf.requeue_count, wf.last_reconciled_version
       FROM work_failures wf
       JOIN items i ON i.id = wf.item_id
       WHERE wf.stage IN ('judge', 'embed') AND wf.parked = 1
         AND i.status = 'live' AND i.tier != ?
       LIMIT ?`,
      'ing_rec_parked_downstream',
    )
    .all<{
      item_id: string;
      stage: WorkStage;
      last_error: WorkFailureCode;
      requeue_count: number;
      last_reconciled_version: string | null;
    }>(pageSize, LEVEL_SECRET, pageSize);

  if (parkedDownstream.length > 0) {
    const unparkStageStmt = db.prepare(
      `UPDATE work_failures
       SET parked = 0, attempts = 0, next_attempt_at = 0,
           requeue_count = ?, last_reconciled_version = ?
       WHERE item_id = ? AND stage = ?`,
      'ing_rec_unpark_stage_wf',
    );
    db.transaction(() => {
      for (const row of parkedDownstream) {
        if (!RECOVERABLE_WORK_FAILURE_CODES.has(row.last_error)) continue;
        const effectiveCount =
          row.last_reconciled_version === input.extractor_version ? Number(row.requeue_count) : 0;
        if (!input.force && effectiveCount >= MAX_AUTO_REQUEUE_PER_VERSION) continue;
        unparkStageStmt.run(effectiveCount + 1, input.extractor_version, row.item_id, row.stage);
        parkedUnparked += 1;
      }
    })();
  }

  // 5. Version-upgrade re-queue: when extractor_version or reconciler_version changes (or force),
  //    re-queue recoverable failed items AND newly-supported 'unsupported' skips that have originals.
  if (versionChanged || input.force) {
    const failedCands = db
      .prepare(
        `SELECT id, media_kind, extract_error, original
         FROM items
         WHERE status = 'live' AND tier != ?
           AND extract_status = 'failed'
           AND original IS NOT NULL
         LIMIT ?`,
        'ing_rec_ver_failed',
      )
      .all<{
        id: string;
        media_kind: MediaKind;
        extract_error: ExtractErrorCode | null;
        original: string | null;
      }>(pageSize, LEVEL_SECRET, pageSize);

    const unsupCands = input.supports
      ? db
          .prepare(
            `SELECT id, media_kind, original
             FROM items
             WHERE status = 'live' AND tier != ?
               AND extract_status = 'skipped' AND extract_error = 'unsupported'
               AND original IS NOT NULL
             LIMIT ?`,
            'ing_rec_ver_unsup',
          )
          .all<{ id: string; media_kind: MediaKind; original: string | null }>(
            pageSize,
            LEVEL_SECRET,
            pageSize,
          )
      : [];

    if (failedCands.length > 0 || unsupCands.length > 0) {
      db.transaction(() => {
        for (const row of failedCands) {
          if (itemHasRestrictedFolder(db, row.id, restrictedFolders)) continue;
          const code = row.extract_error ?? 'failed';
          if (!RECOVERABLE_EXTRACT_ERROR_CODES.has(code)) continue;
          if (!capabilityReadyForMedia(row.media_kind, input)) continue;
          if (input.supports && !supportsOrig(row.original)) continue;
          requeueItemStmt.run(input.now_ms, row.id);
          deleteExtractWfStmt.run(row.id);
          versionUpgradeRequeued += 1;
        }
        for (const row of unsupCands) {
          if (itemHasRestrictedFolder(db, row.id, restrictedFolders)) continue;
          if (!capabilityReadyForMedia(row.media_kind, input)) continue;
          if (!supportsOrig(row.original)) continue;
          requeueItemStmt.run(input.now_ms, row.id);
          deleteExtractWfStmt.run(row.id);
          versionUpgradeRequeued += 1;
        }
      })();
    }
  }

  // 6. Repair any `work_owed(stage='extract')` drift so queue consistency invariant always holds.
  workOwedRepaired = db.transaction(() => {
    const ins = db
      .prepare(
        `INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
         SELECT 'extract', i.id, COALESCE(i.authored_at, i.saved_at),
                COALESCE(wf.next_attempt_at, 0), COALESCE(wf.parked, 0)
         FROM items i
         LEFT JOIN work_failures wf ON wf.item_id = i.id AND wf.stage = 'extract'
         WHERE i.status = 'live' AND i.tier != ? AND i.extract_status = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM work_owed w WHERE w.stage = 'extract' AND w.item_id = i.id
           )
         ON CONFLICT(stage, item_id) DO NOTHING`,
        'ing_rec_repair_ins',
      )
      .run(LEVEL_SECRET).changes;
    const del = db
      .prepare(
        `DELETE FROM work_owed
         WHERE stage = 'extract'
           AND item_id IN (
             SELECT w.item_id FROM work_owed w
             LEFT JOIN items i ON i.id = w.item_id
             WHERE w.stage = 'extract'
               AND (i.id IS NULL OR i.status != 'live' OR i.tier = ? OR i.extract_status != 'pending')
           )`,
        'ing_rec_repair_del',
      )
      .run(LEVEL_SECRET).changes;
    return ins + del;
  })();

  const totalRequeued =
    silentSkipsRequeued +
    mismappedSkipsRequeued +
    sandboxFailuresRequeued +
    parkedUnparked +
    versionUpgradeRequeued;

  const result: ReconcileIngestionResult = {
    extractor_version: input.extractor_version,
    previous_extractor_version: prevState.extractor_version || null,
    reconciler_version: INGESTION_RECONCILER_VERSION,
    version_changed: versionChanged,
    reconciled_at: input.now_ms,
    silent_skips_labeled_names_only: silentSkipsLabeledNamesOnly,
    silent_skips_requeued: silentSkipsRequeued,
    silent_skips_labeled_typed: silentSkipsLabeledTyped,
    mismapped_skips_requeued: mismappedSkipsRequeued,
    sandbox_failures_requeued: sandboxFailuresRequeued,
    parked_unparked: parkedUnparked,
    parked_skipped_unsupported: parkedSkippedUnsupported,
    version_upgrade_requeued: versionUpgradeRequeued,
    work_owed_repaired: workOwedRepaired,
    total_requeued: totalRequeued,
  };

  db.prepare(
    `INSERT INTO ingestion_reconcile_state(
       id, extractor_version, reconciler_version, last_reconciled_at, last_summary_json
     ) VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       extractor_version = excluded.extractor_version,
       reconciler_version = excluded.reconciler_version,
       last_reconciled_at = excluded.last_reconciled_at,
       last_summary_json = excluded.last_summary_json`,
    'ing_state_save',
  ).run(
    input.extractor_version,
    INGESTION_RECONCILER_VERSION,
    input.now_ms,
    JSON.stringify(result),
  );

  return result;
}

const PRUNE_MAX_ITEMS_DEFAULT = 5_000; // number-ok: bounded default per prune pass to keep engine responsive
const PRUNE_MAX_ITEMS_CAP = 50_000; // number-ok: hard cap per prune transaction to bound SQLite lock time
const PRUNE_PAGE_SIZE = 2_000; // number-ok: keyset scan page size for pruneFilteredItems
const PRUNE_DELETE_CHUNK = 500; // number-ok: bound parameter chunk size for DELETE IN (...)
const PRUNE_FOLDER_CHUNK = 200; // number-ok: folder_id IN (...) chunk size for indexed item_folders lookups

const SKIPPED_FOLDERS_CTE = `
WITH RECURSIVE skipped_folders(id) AS (
  SELECT id FROM folders WHERE sync_mode = 'skip'
  UNION ALL
  SELECT c.id FROM folders c
    JOIN skipped_folders s ON c.parent_folder_id = s.id
   WHERE c.sync_mode IS NULL
)
`;

export function pruneFilteredItemsTx(
  db: SqliteDatabase,
  _limits: Limits,
  input: PruneFilteredItemsInput | undefined,
  settle: () => StoreJournalState,
  readonly: boolean,
): PruneFilteredItemsResult {
  const dryRun = input?.dry_run === true;
  if (!dryRun && readonly) throw new Error('Store is read-only');
  const includeJunk = input?.include_junk !== false;
  const includeSkippedFolders = input?.include_skipped_folders !== false;
  const source = input?.source?.trim() || null;
  const accountId = input?.account_id?.trim() || null;
  const folderId = input?.folder_id?.trim() || null;
  const maxItems = Math.max(
    1,
    Math.min(Math.trunc(input?.max_items ?? PRUNE_MAX_ITEMS_DEFAULT), PRUNE_MAX_ITEMS_CAP),
  );

  // Resolve target folder subtree once if folder_id filter is specified.
  let targetFolderSet: Set<string> | null = null;
  if (folderId) {
    const subRows = db
      .prepare(
        `WITH RECURSIVE sub(id) AS (
           SELECT ?
           UNION ALL
           SELECT c.id FROM folders c JOIN sub s ON c.parent_folder_id = s.id
         )
         SELECT id FROM sub`,
        'prune_target_subtree',
      )
      .all<{ id: string }>(200_000, folderId); // number-ok: bounded folder subtree cap
    targetFolderSet = new Set(subRows.map((r) => r.id));
  }

  const scopeClauses: string[] = ["i.status = 'live'", 'i.tier != ?'];
  const scopeParams: SqlParam[] = [LEVEL_SECRET];
  if (source) {
    scopeClauses.push('i.source = ?');
    scopeParams.push(source);
  }
  if (accountId) {
    scopeClauses.push('i.account_id = ?');
    scopeParams.push(accountId);
  }
  const scopeSql = scopeClauses.join(' AND ');

  const matchedIds = new Set<string>();
  let matchedSkippedFolderItems = 0;
  let matchedJunkItems = 0;
  let hasMore = false;

  const collectFolderItems = (
    folderIds: readonly string[],
    kind: 'skipped_folder' | 'junk',
  ): void => {
    const filtered = targetFolderSet
      ? folderIds.filter((id) => targetFolderSet!.has(id))
      : folderIds;
    for (let i = 0; i < filtered.length && !hasMore; i += PRUNE_FOLDER_CHUNK) {
      const chunk = filtered.slice(i, i + PRUNE_FOLDER_CHUNK);
      const remaining = maxItems - matchedIds.size;
      if (remaining <= 0) {
        hasMore = true;
        break;
      }
      const rows = db
        .prepare(
          `SELECT DISTINCT ifd.item_id AS id
             FROM item_folders ifd
             JOIN items i ON i.id = ifd.item_id
            WHERE ifd.folder_id IN (${placeholders(chunk.length)})
              AND ${scopeSql}
              ${kind === 'junk' ? "AND i.media_kind != 'email' AND i.conversation_id IS NULL" : ''}
            LIMIT ?`,
          kind === 'skipped_folder' ? 'prune_skipped_folder_items' : 'prune_junk_folder_items',
        )
        .all<{ id: string }>(remaining + 1, ...chunk, ...scopeParams, remaining + 1);
      for (const row of rows) {
        if (matchedIds.has(row.id)) continue;
        if (matchedIds.size >= maxItems) {
          hasMore = true;
          break;
        }
        matchedIds.add(row.id);
        if (kind === 'skipped_folder') matchedSkippedFolderItems += 1;
        else matchedJunkItems += 1;
      }
    }
  };

  if (includeSkippedFolders) {
    const sfRows = db
      .prepare(
        `${SKIPPED_FOLDERS_CTE} SELECT id FROM skipped_folders`,
        'prune_list_skipped_folders',
      )
      .all<{ id: string }>(200_000); // number-ok: bounded skipped folders scan
    if (sfRows.length > 0) {
      collectFolderItems(
        sfRows.map((r) => r.id),
        'skipped_folder',
      );
    }
  }

  if (includeJunk && !hasMore) {
    // 1. Fast path: find all junk directories (node_modules, .git, *.lrdata, etc.) in folders table,
    // then collect their items via idx_item_folders_folder without touching unrelated rows.
    const junkFolderIds: string[] = [];
    const folderStmt = db.prepare(
      'SELECT id, path, name FROM folders WHERE id > ? ORDER BY id ASC LIMIT ?',
      'prune_scan_junk_folders',
    );
    walkKeysetPages<{ id: string; path: string | null; name: string }, string>(
      folderStmt,
      PRUNE_PAGE_SIZE,
      '',
      (last) => last.id,
      (cursor, limit) => [cursor, limit],
      (rows) => {
        for (const r of rows) {
          if (classifyJunkFilePath(r.path ?? r.name, { isDirectory: true }) !== null) {
            junkFolderIds.push(r.id);
          }
        }
      },
    );
    if (junkFolderIds.length > 0) {
      collectFolderItems(junkFolderIds, 'junk');
    }

    // 2. Junk filenames (.DS_Store, Thumbs.db, ._*, ~$*, *.lrprev, *.tmp, etc.) on non-email items.
    if (!hasMore) {
      const folderClause = targetFolderSet
        ? `AND EXISTS (
             SELECT 1 FROM item_folders ifd
              WHERE ifd.item_id = i.id AND ifd.folder_id IN (${placeholders(Math.min(targetFolderSet.size, 500))})
           )`
        : '';
      const folderParams: SqlParam[] = targetFolderSet ? [...targetFolderSet].slice(0, 500) : [];
      const stmt = db.prepare(
        `SELECT i.id, i.conversation_id, i.parent_item_id, i.title, i.metadata_json, i.original
           FROM items i
          WHERE ${scopeSql}
            ${folderClause}
            AND i.id > ?
            AND i.media_kind != 'email'
            AND (i.conversation_id IS NULL OR i.parent_item_id IS NOT NULL)
          ORDER BY i.id ASC
          LIMIT ?`,
        'prune_scan_junk_files',
      );
      walkKeysetPages<
        {
          id: string;
          conversation_id: string | null;
          parent_item_id: string | null;
          title: string | null;
          metadata_json: string | null;
          original: string | null;
        },
        string
      >(
        stmt,
        PRUNE_PAGE_SIZE,
        '',
        (last) => last.id,
        (cursor, limit) => [...scopeParams, ...folderParams, cursor, limit],
        (rows) => {
          for (const row of rows) {
            if (matchedIds.has(row.id)) continue;
            let isJunk = false;
            if (row.parent_item_id !== null) {
              const orig = parseItemOriginal(row.original);
              const reason = classifyJunkFilename(orig?.filename ?? row.title);
              isJunk = reason === 'os_junk' || reason === 'lock_file';
            } else if (row.conversation_id === null) {
              const meta = parseJsonObject(row.metadata_json ?? undefined);
              const metaPath = typeof meta.path === 'string' ? meta.path : null;
              const orig = parseItemOriginal(row.original);
              const candidate = metaPath ?? row.title ?? orig?.filename ?? null;
              isJunk = classifyJunkFilePath(candidate) !== null;
            }
            if (!isJunk) continue;
            if (matchedIds.size >= maxItems) {
              hasMore = true;
              return false;
            }
            matchedIds.add(row.id);
            matchedJunkItems += 1;
          }
        },
      );
    }
  }

  let deletedItems = 0;
  if (!dryRun && matchedIds.size > 0) {
    const ids = [...matchedIds];
    deletedItems = runWriteTx(db, undefined, () => {
      let total = 0;
      for (let i = 0; i < ids.length; i += PRUNE_DELETE_CHUNK) {
        const chunk = ids.slice(i, i + PRUNE_DELETE_CHUNK);
        const ph = placeholders(chunk.length);
        db.prepare(
          `DELETE FROM owner_rules WHERE target_kind = 'item' AND target_id IN (${ph})`,
          'prune_del_item_rules',
        ).run(...chunk);
        const res = db
          .prepare(`DELETE FROM items WHERE id IN (${ph}) AND tier != ?`, 'prune_del_items')
          .run(...chunk, LEVEL_SECRET);
        total += res.changes;
      }
      db.prepare(
        `UPDATE journal_state
            SET clear_owed_since = COALESCE(clear_owed_since, ?)
          WHERE id = 1`,
        'prune_mark_journal',
      ).run(Date.now());
      return total;
    });
  }

  const journalState =
    !dryRun && deletedItems > 0
      ? settle()
      : (() => {
          const js = db
            .prepare('SELECT clear_owed_since FROM journal_state WHERE id = 1', 'prune_get_journal')
            .get<{ clear_owed_since: number | null }>();
          const orig = db
            .prepare('SELECT COUNT(*) AS n FROM originals_owed', 'prune_cnt_orig')
            .get<{ n: number }>();
          const media = db
            .prepare('SELECT COUNT(*) AS n FROM media_owed', 'prune_cnt_media')
            .get<{ n: number }>();
          return {
            clear_owed_since: js?.clear_owed_since ?? null,
            originals_owed: orig?.n ?? 0,
            media_owed: media?.n ?? 0,
          };
        })();

  return {
    dry_run: dryRun,
    matched_junk_items: matchedJunkItems,
    matched_skipped_folder_items: matchedSkippedFolderItems,
    deleted_items: deletedItems,
    has_more: hasMore,
    originals_owed: journalState.originals_owed,
    media_owed: journalState.media_owed,
    clear_owed_since: journalState.clear_owed_since,
  };
}
