// Ingestion completeness audit and versioned self-healing reconciler.
// Strictly content-free aggregates and bounded, idempotent SQL transitions.

import type {
  IngestionAuditReport,
  IngestionParkedBucket,
  IngestionReasonBucket,
  IngestionReconcileState,
  IngestionSourceSummary,
  ReconcileIngestionInput,
  ReconcileIngestionResult,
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
import { backfillFallbackDmTitles } from './conversations.ts';
import { walkKeysetPages, type SqliteDatabase } from './driver.ts';
import { placeholders } from './filters.ts';
import { parseItemOriginal, parseJsonObject } from './helpers.ts';
import { runWriteTx } from './write-path.ts';

export const INGESTION_RECONCILER_VERSION = 7;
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

function readFolderSyncDirty(db: SqliteDatabase): boolean {
  const row = db
    .prepare(
      'SELECT folder_sync_dirty FROM ingestion_reconcile_state WHERE id = 1',
      'ing_state_dirty_get',
    )
    .get<{ folder_sync_dirty?: number }>();
  return row === undefined || row === null ? true : Number(row.folder_sync_dirty ?? 1) !== 0;
}

export function markFolderSyncDirty(db: SqliteDatabase): void {
  db.prepare(
    'UPDATE ingestion_reconcile_state SET folder_sync_dirty = 1 WHERE id = 1',
    'ing_state_dirty_set',
  ).run();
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
  return readIngestionAuditInternal(db, limits);
}

export function readIngestionAuditInternal(
  db: SqliteDatabase,
  limits: Limits,
): IngestionAuditReport {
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
       CROSS JOIN items i ON i.id = wf.item_id
       WHERE wf.parked = 1 AND i.status = 'live' AND i.tier != ${LEVEL_SECRET}
       GROUP BY i.source
       LIMIT ?`,
      'ing_audit_parked_src',
    )
    .all<{ source: string; cnt: number }>(AUDIT_BUCKET_MAX_ROWS, AUDIT_BUCKET_MAX_ROWS);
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
      `SELECT COUNT(*) AS cnt FROM items INDEXED BY idx_items_skipped_silent
       WHERE status = 'live' AND tier != ${LEVEL_SECRET} AND extract_status = 'skipped' AND extract_error IS NULL`,
      'ing_audit_silent',
    )
    .get<{ cnt: number }>();
  const silentSkipCount = Number(silentRow?.cnt ?? 0);

  const unexplainedSkipOrigRow = db
    .prepare(
      `${RESTRICTED_FOLDERS_CTE}
       SELECT COUNT(*) AS cnt FROM items i INDEXED BY idx_items_skipped_with_orig
       WHERE i.status = 'live' AND i.tier != ${LEVEL_SECRET}
         AND i.extract_status = 'skipped'
         AND i.original IS NOT NULL
         AND (i.extract_error IS NULL OR i.extract_error NOT IN ('names_only', 'unsupported', 'too_large', 'empty', 'encrypted_pdf', 'migrated_unextracted'))
         AND NOT EXISTS (
           SELECT 1 FROM item_folders ifd
           JOIN restricted_folders rf ON rf.id = ifd.folder_id
           WHERE ifd.item_id = i.id
         )`,
      'ing_audit_skip_orig',
    )
    .get<{ cnt: number }>();
  const skippedWithOriginalUnexplained = Number(unexplainedSkipOrigRow?.cnt ?? 0);

  const recoverableFailedRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM items INDEXED BY idx_items_failed_with_orig
       WHERE status = 'live' AND tier != ${LEVEL_SECRET}
         AND extract_status = 'failed'
         AND original IS NOT NULL`,
      'ing_audit_rec_fail',
    )
    .get<{ cnt: number }>();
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
       FROM items i INDEXED BY idx_items_failed_extract
       WHERE i.status = 'live' AND i.tier != ${LEVEL_SECRET} AND i.extract_status = 'failed'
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
    }>(AUDIT_BUCKET_MAX_ROWS, AUDIT_BUCKET_MAX_ROWS);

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
       CROSS JOIN items i ON i.id = wf.item_id
       WHERE wf.parked = 1 AND i.status = 'live' AND i.tier != ${LEVEL_SECRET}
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
    }>(AUDIT_BUCKET_MAX_ROWS, AUDIT_BUCKET_MAX_ROWS);

  const pendingNotOwedRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM items i INDEXED BY idx_items_pending_extract
       WHERE i.status = 'live' AND i.tier != ${LEVEL_SECRET} AND i.extract_status = 'pending'
         AND NOT EXISTS (
           SELECT 1 FROM work_owed w WHERE w.stage = 'extract' AND w.item_id = i.id
         )`,
      'ing_audit_pend_missing',
    )
    .get<{ cnt: number }>();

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
  const folderSyncDirty = readFolderSyncDirty(db);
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
  let promotedNamesOnlyRequeued = 0;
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
         SELECT i.id FROM items i INDEXED BY idx_items_skipped_silent
         WHERE i.status = 'live' AND i.tier != ${LEVEL_SECRET}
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
      const changed = db.transaction(() => labelRestrictedStmt.run(pageSize).changes)();
      silentSkipsLabeledNamesOnly += changed;
      if (changed < pageSize) break;
    }
  }

  // Remaining silent skips (not in restricted folders): classify or re-queue if eligible original exists.
  const selectSilentStmt = db.prepare(
    `SELECT id, media_kind, body_text, original, metadata_json
     FROM items INDEXED BY idx_items_skipped_silent
     WHERE status = 'live' AND tier != ${LEVEL_SECRET}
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
    }>(pageSize, pageSize);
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

  // 1b. Promote `names_only` skips that are no longer inside a restricted folder
  //     (e.g. a subfolder overridden to `full` under a `names_only` ancestor).
  //     Skip the full-table scan on routine restarts when no folder sync_mode/parent changed.
  if (versionChanged || input.force === true || folderSyncDirty) {
    const selectPromotedNamesOnlyStmt = db.prepare(
      `${RESTRICTED_FOLDERS_CTE}
       SELECT i.id, i.source, i.media_kind, i.original, i.metadata_json
       FROM items i
       WHERE i.status = 'live' AND i.tier != ?
         AND i.extract_status = 'skipped' AND i.extract_error = 'names_only'
         AND i.body_text IS NULL
         AND i.id > ?
         AND NOT EXISTS (
           SELECT 1 FROM item_folders ifd
           JOIN restricted_folders rf ON rf.id = ifd.folder_id
           WHERE ifd.item_id = i.id
         )
       ORDER BY i.id ASC
       LIMIT ?`,
      'ing_rec_promoted_names_only',
    );
    let promotedAfterId = '';
    for (;;) {
      const batch = selectPromotedNamesOnlyStmt.all<{
        id: string;
        source: string;
        media_kind: MediaKind;
        original: string | null;
        metadata_json: string;
      }>(pageSize, LEVEL_SECRET, promotedAfterId, pageSize);
      if (batch.length === 0) break;
      promotedAfterId = batch[batch.length - 1]!.id;
      db.transaction(() => {
        for (const row of batch) {
          if (row.original !== null) {
            if (supportsOrig(row.original)) {
              requeueItemStmt.run(input.now_ms, row.id);
              deleteExtractWfStmt.run(row.id);
              promotedNamesOnlyRequeued += 1;
            } else {
              setSkipErrStmt.run('unsupported', row.id);
            }
          } else if (row.media_kind === 'video') {
            setSkipErrStmt.run('unsupported', row.id);
          } else {
            const reason = classifyNoOriginalSkipReason(
              row.media_kind,
              row.metadata_json,
              limits.EXTRACT_MAX_FILE_BYTES,
            );
            if (reason === 'too_large' || reason === 'unsupported') {
              setSkipErrStmt.run(reason, row.id);
            } else if (input.can_fetch_original_source?.(row.source)) {
              requeueItemStmt.run(input.now_ms, row.id);
              deleteExtractWfStmt.run(row.id);
              promotedNamesOnlyRequeued += 1;
            }
          }
        }
      })();
      if (batch.length < pageSize) break;
    }
  }

  // 2. Heal mis-mapped `extract_status = 'skipped' AND extract_error = 'failed'` (old toExtractErrorCode bug).
  const selectMismappedStmt = db.prepare(
    `SELECT id, original
     FROM items INDEXED BY idx_items_skipped_with_orig
     WHERE status = 'live' AND tier != ${LEVEL_SECRET}
       AND extract_status = 'skipped' AND extract_error = 'failed'
       AND original IS NOT NULL
     LIMIT ?`,
    'ing_rec_mismapped',
  );
  for (;;) {
    const batch = selectMismappedStmt.all<{ id: string; original: string | null }>(
      pageSize,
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
      `SELECT id, original FROM items INDEXED BY idx_items_failed_with_orig
       WHERE status = 'live' AND tier != ${LEVEL_SECRET}
         AND extract_status = 'failed' AND extract_error = 'sandbox_unavailable'
         AND original IS NOT NULL
       LIMIT ?`,
      'ing_rec_sandbox_fail',
    );
    for (;;) {
      const batch = selectSandboxStmt.all<{ id: string; original: string | null }>(
        pageSize,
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

  // 4. Heal parked transient `work_failures` (stage = 'extract') with bounded requeue count per version,
  //    paginated by keyset so large backlogs are never truncated at one STORE_PAGE_ROWS batch.
  const selectParkedExtStmt = db.prepare(
    `SELECT wf.item_id, wf.last_error, wf.requeue_count, wf.last_reconciled_version,
            i.media_kind, i.original
     FROM work_failures wf
     CROSS JOIN items i ON i.id = wf.item_id
     WHERE wf.stage = 'extract' AND wf.parked = 1
       AND i.status = 'live' AND i.tier != ${LEVEL_SECRET} AND i.extract_status = 'pending'
       AND wf.item_id > ?
     ORDER BY wf.item_id ASC
     LIMIT ?`,
    'ing_rec_parked_ext',
  );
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
  const skipNamesOnlyStmt = db.prepare(
    `UPDATE items SET extract_status = 'skipped', extract_error = 'names_only', updated_at = ?
     WHERE id = ?`,
    'ing_rec_park_no',
  );
  let parkedExtAfterId = '';
  for (;;) {
    const parkedRows = selectParkedExtStmt.all<{
      item_id: string;
      last_error: WorkFailureCode;
      requeue_count: number;
      last_reconciled_version: string | null;
      media_kind: MediaKind;
      original: string | null;
    }>(pageSize, parkedExtAfterId, pageSize);
    if (parkedRows.length === 0) break;
    parkedExtAfterId = parkedRows[parkedRows.length - 1]!.item_id;
    db.transaction(() => {
      for (const row of parkedRows) {
        if (itemHasRestrictedFolder(db, row.item_id, restrictedFolders)) {
          skipNamesOnlyStmt.run(input.now_ms, row.item_id);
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
    if (parkedRows.length < pageSize) break;
  }

  // 4b. Unpark transient `judge` / `embed` work_failures bounded by MAX_AUTO_REQUEUE_PER_VERSION,
  //     paginated by (item_id, stage) across the full table.
  const selectParkedDownstreamStmt = db.prepare(
    `SELECT wf.item_id, wf.stage, wf.last_error, wf.requeue_count, wf.last_reconciled_version
     FROM work_failures wf
     CROSS JOIN items i ON i.id = wf.item_id
     WHERE wf.stage IN ('judge', 'embed') AND wf.parked = 1
       AND i.status = 'live' AND i.tier != ${LEVEL_SECRET}
       AND (wf.item_id > ? OR (wf.item_id = ? AND wf.stage > ?))
     ORDER BY wf.item_id ASC, wf.stage ASC
     LIMIT ?`,
    'ing_rec_parked_downstream',
  );
  const unparkStageStmt = db.prepare(
    `UPDATE work_failures
     SET parked = 0, attempts = 0, next_attempt_at = 0,
         requeue_count = ?, last_reconciled_version = ?
     WHERE item_id = ? AND stage = ?`,
    'ing_rec_unpark_stage_wf',
  );
  let parkedDownAfterId = '';
  let parkedDownAfterStage = '';
  for (;;) {
    const parkedDownstream = selectParkedDownstreamStmt.all<{
      item_id: string;
      stage: WorkStage;
      last_error: WorkFailureCode;
      requeue_count: number;
      last_reconciled_version: string | null;
    }>(pageSize, parkedDownAfterId, parkedDownAfterId, parkedDownAfterStage, pageSize);
    if (parkedDownstream.length === 0) break;
    const last = parkedDownstream[parkedDownstream.length - 1]!;
    parkedDownAfterId = last.item_id;
    parkedDownAfterStage = last.stage;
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
    if (parkedDownstream.length < pageSize) break;
  }

  // 5. Version-upgrade re-queue: when extractor_version or reconciler_version changes (or force),
  //    loop across ALL pages to heal recoverable failed items (including original=NULL items whose
  //    connector implements fetchOriginal), misclassified failed videos, newly-supported skips,
  //    and scanned empty PDFs once a vision (`see`) model is available.
  if (versionChanged || input.force) {
    const selectFailedStmt = db.prepare(
      `SELECT id, source, media_kind, extract_error, original, metadata_json
       FROM items INDEXED BY idx_items_failed_extract
       WHERE status = 'live' AND tier != ${LEVEL_SECRET}
         AND extract_status = 'failed'
         AND id > ?
       ORDER BY id ASC
       LIMIT ?`,
      'ing_rec_ver_failed',
    );
    let failedAfterId = '';
    for (;;) {
      const failedCands = selectFailedStmt.all<{
        id: string;
        source: string;
        media_kind: MediaKind;
        extract_error: ExtractErrorCode | null;
        original: string | null;
        metadata_json: string;
      }>(pageSize, failedAfterId, pageSize);
      if (failedCands.length === 0) break;
      failedAfterId = failedCands[failedCands.length - 1]!.id;
      db.transaction(() => {
        for (const row of failedCands) {
          if (itemHasRestrictedFolder(db, row.id, restrictedFolders)) {
            skipNamesOnlyStmt.run(input.now_ms, row.id);
            deleteExtractWfStmt.run(row.id);
            continue;
          }
          if (row.media_kind === 'video') {
            skipUnsupportedStmt.run(input.now_ms, row.id);
            deleteExtractWfStmt.run(row.id);
            continue;
          }
          const code = row.extract_error ?? 'failed';
          if (!RECOVERABLE_EXTRACT_ERROR_CODES.has(code)) continue;
          if (!capabilityReadyForMedia(row.media_kind, input)) continue;
          if (row.original !== null) {
            if (input.supports && !supportsOrig(row.original)) continue;
          } else {
            const skipReason = classifyNoOriginalSkipReason(
              row.media_kind,
              row.metadata_json,
              limits.EXTRACT_MAX_FILE_BYTES,
            );
            if (skipReason === 'too_large' || skipReason === 'unsupported') {
              setSkipErrStmt.run(skipReason, row.id);
              deleteExtractWfStmt.run(row.id);
              continue;
            }
            if (!input.can_fetch_original_source?.(row.source)) continue;
          }
          requeueItemStmt.run(input.now_ms, row.id);
          deleteExtractWfStmt.run(row.id);
          versionUpgradeRequeued += 1;
        }
      })();
      if (failedCands.length < pageSize) break;
    }

    if (input.supports) {
      const selectUnsupStmt = db.prepare(
        `SELECT id, media_kind, original
         FROM items INDEXED BY idx_items_skipped_with_orig
         WHERE status = 'live' AND tier != ${LEVEL_SECRET}
           AND extract_status = 'skipped' AND extract_error = 'unsupported'
           AND original IS NOT NULL
           AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        'ing_rec_ver_unsup',
      );
      let unsupAfterId = '';
      for (;;) {
        const unsupCands = selectUnsupStmt.all<{
          id: string;
          media_kind: MediaKind;
          original: string | null;
        }>(pageSize, unsupAfterId, pageSize);
        if (unsupCands.length === 0) break;
        unsupAfterId = unsupCands[unsupCands.length - 1]!.id;
        db.transaction(() => {
          for (const row of unsupCands) {
            if (itemHasRestrictedFolder(db, row.id, restrictedFolders)) continue;
            if (!capabilityReadyForMedia(row.media_kind, input)) continue;
            if (!supportsOrig(row.original)) continue;
            requeueItemStmt.run(input.now_ms, row.id);
            deleteExtractWfStmt.run(row.id);
            versionUpgradeRequeued += 1;
          }
        })();
        if (unsupCands.length < pageSize) break;
      }
    }

    if (input.see_available) {
      const selectEmptyPdfStmt = db.prepare(
        `SELECT id, original
         FROM items INDEXED BY idx_items_skipped_with_orig
         WHERE status = 'live' AND tier != ${LEVEL_SECRET}
           AND extract_status = 'skipped' AND extract_error = 'empty'
           AND media_kind = 'document'
           AND original IS NOT NULL
           AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        'ing_rec_ver_empty_pdf',
      );
      let emptyPdfAfterId = '';
      for (;;) {
        const emptyCands = selectEmptyPdfStmt.all<{ id: string; original: string | null }>(
          pageSize,
          emptyPdfAfterId,
          pageSize,
        );
        if (emptyCands.length === 0) break;
        emptyPdfAfterId = emptyCands[emptyCands.length - 1]!.id;
        db.transaction(() => {
          for (const row of emptyCands) {
            if (itemHasRestrictedFolder(db, row.id, restrictedFolders)) continue;
            const orig = parseItemOriginal(row.original);
            if (!orig) continue;
            const isPdf =
              orig.mime_type.toLowerCase() === 'application/pdf' ||
              Boolean(orig.filename?.toLowerCase().endsWith('.pdf'));
            if (!isPdf) continue;
            requeueItemStmt.run(input.now_ms, row.id);
            deleteExtractWfStmt.run(row.id);
            versionUpgradeRequeued += 1;
          }
        })();
        if (emptyCands.length < pageSize) break;
      }
    }
  }

  // 6. Repair any `work_owed(stage='extract')` drift and clean up stale empty-text `embed` parks.
  workOwedRepaired = db.transaction(() => {
    const ins = db
      .prepare(
        `INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
         SELECT 'extract', i.id, COALESCE(i.authored_at, i.saved_at),
                COALESCE(wf.next_attempt_at, 0), COALESCE(wf.parked, 0)
         FROM items i INDEXED BY idx_items_pending_extract
         LEFT JOIN work_failures wf ON wf.item_id = i.id AND wf.stage = 'extract'
         WHERE i.status = 'live' AND i.tier != ${LEVEL_SECRET} AND i.extract_status = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM work_owed w WHERE w.stage = 'extract' AND w.item_id = i.id
           )
         ON CONFLICT(stage, item_id) DO NOTHING`,
        'ing_rec_repair_ins',
      )
      .run().changes;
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
    // Clear legacy parked/owed embed rows for items with zero-length text (nothing to chunk or embed).
    const delEmptyEmbedWf = db
      .prepare(
        `DELETE FROM work_failures
         WHERE stage = 'embed'
           AND item_id IN (
             SELECT wf.item_id FROM work_failures wf
             LEFT JOIN items i ON i.id = wf.item_id
             WHERE wf.stage = 'embed'
               AND (i.id IS NULL OR i.status != 'live' OR i.body_chars <= 0)
           )`,
        'ing_rec_clean_empty_embed_wf',
      )
      .run().changes;
    const delEmptyEmbedOwed = db
      .prepare(
        `DELETE FROM work_owed
         WHERE stage = 'embed'
           AND item_id IN (
             SELECT w.item_id FROM work_owed w
             LEFT JOIN items i ON i.id = w.item_id
             WHERE w.stage = 'embed'
               AND (i.id IS NULL OR i.status != 'live' OR i.body_chars <= 0)
           )`,
        'ing_rec_clean_empty_embed_owed',
      )
      .run().changes;
    // On reconciler/extractor upgrade, unpark transient embed failures (stalled/provider/cancelled) once.
    if (versionChanged || input.force) {
      const embedRecoverable = db
        .prepare(
          `SELECT wf.item_id, wf.requeue_count
           FROM work_failures wf
           CROSS JOIN items i ON i.id = wf.item_id
           WHERE wf.stage = 'embed' AND wf.parked = 1
             AND i.status = 'live' AND i.body_chars > 0
             AND wf.last_error IN ('stalled', 'provider_error', 'model_unavailable', 'cancelled')
             AND wf.requeue_count < ?
           LIMIT ?`,
          'ing_rec_unpark_embed_sel',
        )
        .all<{ item_id: string; requeue_count: number }>(
          pageSize,
          MAX_AUTO_REQUEUE_PER_VERSION,
          pageSize,
        );
      const unparkEmbedWf = db.prepare(
        `UPDATE work_failures
            SET parked = 0, attempts = 0, next_attempt_at = ?,
                requeue_count = requeue_count + 1, last_reconciled_version = ?
          WHERE item_id = ? AND stage = 'embed'`,
        'ing_rec_unpark_embed_wf',
      );
      const unparkEmbedOwed = db.prepare(
        `UPDATE work_owed SET parked = 0, ready_at = ? WHERE item_id = ? AND stage = 'embed'`,
        'ing_rec_unpark_embed_owed',
      );
      for (const row of embedRecoverable) {
        unparkEmbedWf.run(input.now_ms, input.extractor_version, row.item_id);
        unparkEmbedOwed.run(input.now_ms, row.item_id);
        parkedUnparked += 1;
      }
    }
    return ins + del + delEmptyEmbedWf + delEmptyEmbedOwed;
  })();

  if (versionChanged || input.force) {
    backfillFallbackDmTitles(db, pageSize);
  }

  const totalRequeued =
    silentSkipsRequeued +
    promotedNamesOnlyRequeued +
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
    promoted_names_only_requeued: promotedNamesOnlyRequeued,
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
       id, extractor_version, reconciler_version, last_reconciled_at, last_summary_json, folder_sync_dirty
     ) VALUES (1, ?, ?, ?, ?, 0)
     ON CONFLICT(id) DO UPDATE SET
       extractor_version = excluded.extractor_version,
       reconciler_version = excluded.reconciler_version,
       last_reconciled_at = excluded.last_reconciled_at,
       last_summary_json = excluded.last_summary_json,
       folder_sync_dirty = 0`,
    'ing_state_save',
  ).run(
    input.extractor_version,
    INGESTION_RECONCILER_VERSION,
    input.now_ms,
    JSON.stringify(result),
  );

  return result;
}
