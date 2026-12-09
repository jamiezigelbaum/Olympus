// Write-path sub-operations called inside the single write transaction of `write-path.ts`:
// edit-only text updates, judge verdict recording, hash-checked chunk replacement, and rescreen.

import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportedItemInspection,
  ImportedItemKey,
  RecordJudgeVerdictInput,
  RecordJudgeVerdictResult,
  ReplaceChunksInput,
  ReplaceChunksResult,
  RescreenItemResult,
  UpsertItemInput,
  UpsertItemResult,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ItemStatus,
  type Level,
  type TierSource,
} from '../types.ts';
import {
  ENDED_ROW_HOLDS_TEXT_SQL,
  endItem,
  resolveChunkMediaPaths,
  runLiveItemStatement,
  writeChunksForItem,
  type ChunkAnchor,
} from './chunks.ts';
import type { SqliteDatabase } from './driver.ts';
import { assertWithinLimit, hashItemId, originalKindFromRaw, parseJsonObject } from './helpers.ts';
import {
  applyItemChunks,
  computeBodyHash,
  resolveWriteTier,
  type DbItemRow,
} from './write-helpers.ts';

const EDIT_ITEM_SQL = `UPDATE items SET
  title = ?, body_text = ?, body_chars = ?, body_hash = ?, updated_at = ?,
  tier = ?, tier_source = ?, tier_model = ?, judge_version = ?,
  judged_hash = ?, judged_at = ?, screened_hash = ?, metadata_json = ?, original = ?
WHERE id = ?`;

export function writeEditExisting(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  secretScreen: SecretScreen,
  ex: DbItemRow,
  input: UpsertItemInput,
  now: number,
): UpsertItemResult {
  resolveChunkMediaPaths(dataDir, input.chunks);
  const candBody = input.body_text !== undefined ? input.body_text : ex.body_text;
  const bodyHash = computeBodyHash(input.body_hash, input.body_text, ex.body_hash);
  const bodyChanged = ex.body_hash !== bodyHash;
  const rawMeta = JSON.stringify({ ...parseJsonObject(ex.metadata_json), edited_at: now });

  const resolved = resolveWriteTier({
    db,
    secretScreen,
    kind: 'upsert',
    input,
    ex,
    itemId: ex.id,
    accountId: ex.account_id,
    source: ex.source,
    parentItemId: ex.parent_item_id,
    convId: ex.conversation_id,
    senderId: ex.sender_identity_id,
    folders: { kind: 'table', itemId: ex.id },
    people: { kind: 'table', itemId: ex.id },
    rawTitle: ex.title,
    rawMeta,
    candBody,
    bodyHash,
    bodyChanged,
  });

  if (resolved.tier === LEVEL_SECRET) {
    endItem(db, {
      kind: 'secret',
      itemId: ex.id,
      tierSource: resolved.tierSource,
      status: ex.status === 'superseded' ? 'superseded' : 'live',
      now,
    });
    return {
      item_id: ex.id,
      tier: LEVEL_SECRET,
      tier_source: resolved.tierSource,
      saved_at: ex.saved_at,
      body_hash: null,
      screened_hash: null,
      secret_detected: resolved.secretDetected,
      created: false,
      body_changed: false,
      chunks_replaced: false,
      purged_derived: true,
      original: null,
    };
  }

  const nextOriginalJson =
    ex.status !== 'live' || input.original === null ? null : (ex.original ?? null);

  runLiveItemStatement({ tier: resolved.tier, status: ex.status }, () =>
    db
      .prepare(EDIT_ITEM_SQL, 'write_edit_item')
      .run(
        ex.title,
        candBody,
        candBody === null ? 0 : candBody.length,
        bodyHash,
        now,
        resolved.tier,
        resolved.tierSource,
        resolved.tierModel,
        resolved.judgeVersion,
        resolved.judgedHash,
        resolved.judgedAt,
        resolved.screenedHash,
        rawMeta,
        nextOriginalJson,
        ex.id,
      ),
  );

  const { chunksReplaced, purgedDerived } = applyItemChunks({
    db,
    dataDir,
    limits,
    anchor: {
      id: ex.id,
      account_id: ex.account_id,
      conversation_id: ex.conversation_id,
      status: ex.status,
      tier: resolved.tier,
      body_hash: bodyHash,
      body_text: candBody,
    },
    chunks: input.chunks,
    deleteExistingOnOmit: true,
    bodyChanged,
    hadExisting: true,
    now,
  });

  return {
    item_id: ex.id,
    tier: resolved.tier,
    tier_source: resolved.tierSource,
    saved_at: ex.saved_at,
    body_hash: bodyHash,
    screened_hash: resolved.screenedHash,
    secret_detected: resolved.secretDetected,
    created: false,
    body_changed: bodyChanged,
    chunks_replaced: chunksReplaced,
    purged_derived: purgedDerived,
    original: originalKindFromRaw(nextOriginalJson),
  };
}

export function handleVerdict(
  db: SqliteDatabase,
  input: RecordJudgeVerdictInput,
): RecordJudgeVerdictResult {
  const ex = db
    .prepare(
      'SELECT id, status, tier, tier_source, body_hash FROM items WHERE id = ?',
      'verdict_get',
    )
    .get<{
      id: string;
      status: ItemStatus;
      tier: Level;
      tier_source: TierSource;
      body_hash: string | null;
    }>(input.item_id);
  if (!ex) throw new Error(`Item not found: ${input.item_id}`);
  const ok =
    (input.level === LEVEL_PRIVATE || input.level === LEVEL_SECURE) &&
    ex.status === 'live' &&
    Number(ex.tier) !== LEVEL_SECRET &&
    ex.tier_source === 'pending' &&
    ex.body_hash !== null &&
    ex.body_hash === input.judged_hash;
  if (!ok) {
    return { applied: false, item_id: ex.id, tier: ex.tier, tier_source: ex.tier_source };
  }
  const now = Date.now();
  const judgedAt = input.judged_at ?? now;
  runLiveItemStatement({ tier: input.level, status: 'live' }, () =>
    db
      .prepare(
        `UPDATE items SET tier = ?, tier_source = 'judge', tier_model = ?, judge_version = ?,
           judged_hash = ?, judged_at = ?, updated_at = ? WHERE id = ?`,
        'verdict_apply',
      )
      .run(input.level, input.model, input.judge_version, input.judged_hash, judgedAt, now, ex.id),
  );
  db.prepare(
    `INSERT OR REPLACE INTO item_judge_verdicts(
       item_id, judged_hash, level, judge_version, tier_model, judged_at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
    'verdict_jv',
  ).run(ex.id, input.judged_hash, input.level, input.judge_version, input.model, judgedAt);
  db.prepare(
    "DELETE FROM work_failures WHERE item_id = ? AND stage = 'judge'",
    'verdict_clr_wf',
  ).run(ex.id);
  return { applied: true, item_id: ex.id, tier: input.level, tier_source: 'judge' };
}

export function handleReplaceChunks(
  db: SqliteDatabase,
  dataDir: string,
  limits: Limits,
  input: ReplaceChunksInput,
): ReplaceChunksResult {
  const ex = db
    .prepare(
      'SELECT id, account_id, conversation_id, status, tier, body_hash, body_text FROM items WHERE id = ?',
      'chunks_get',
    )
    .get<ChunkAnchor>(input.item_id);
  if (!ex || ex.status !== 'live' || Number(ex.tier) === LEVEL_SECRET) {
    return { applied: false, reason: 'member_not_eligible' };
  }
  if (ex.body_hash !== input.expected_body_hash) {
    return { applied: false, reason: 'stale_body' };
  }
  resolveChunkMediaPaths(dataDir, input.chunks);
  const written = writeChunksForItem(db, dataDir, limits, ex, input.chunks, Date.now());
  return written.applied ? { applied: true } : { applied: false, reason: written.reason };
}

export function handleRescreen(
  db: SqliteDatabase,
  secretScreen: SecretScreen,
  itemId: string,
): RescreenItemResult {
  const ex = db.prepare('SELECT * FROM items WHERE id = ?', 'rescreen_get').get<DbItemRow>(itemId);
  if (!ex || ex.status !== 'live' || Number(ex.tier) === LEVEL_SECRET) {
    return {
      applied: false,
      item_id: itemId,
      tier: ex ? (Number(ex.tier) as Level) : LEVEL_SECURE,
      tier_source: ex?.tier_source ?? 'pending',
      screened_hash: ex?.screened_hash ?? null,
      secret_detected: false,
      purged_derived: false,
    };
  }
  const now = Date.now();
  const nextScreened = ex.body_hash ?? ex.screened_hash ?? null;
  const scr = secretScreen.screen({
    title: ex.title,
    body_text: ex.body_text,
    metadata: parseJsonObject(ex.metadata_json),
  });
  if (scr.secret_detected) {
    endItem(db, { kind: 'secret', itemId: ex.id, tierSource: 'secret_screen', now });
    return {
      applied: true,
      item_id: ex.id,
      tier: LEVEL_SECRET,
      tier_source: 'secret_screen',
      screened_hash: null,
      secret_detected: true,
      purged_derived: true,
    };
  }
  db.prepare(
    'UPDATE items SET screened_hash = ?, updated_at = ? WHERE id = ?',
    'rescreen_clean',
  ).run(nextScreened, now, ex.id);
  db.prepare(
    "DELETE FROM work_failures WHERE item_id = ? AND stage = 'screen'",
    'rescreen_clr_wf',
  ).run(ex.id);
  return {
    applied: true,
    item_id: ex.id,
    tier: Number(ex.tier) as Level,
    tier_source: ex.tier_source,
    screened_hash: nextScreened,
    secret_detected: false,
    purged_derived: false,
  };
}

interface InspectRow {
  readonly req_idx: number;
  readonly item_id: string;
  readonly tier: number;
  readonly status: ItemStatus;
  readonly holds_text: number;
  readonly holds_pieces: number;
  readonly holds_vectors: number;
  readonly holds_search_rows: number;
}

const INSPECT_IMPORTED_SQL = `WITH req AS (
  SELECT
    CAST(key AS INTEGER) AS req_idx,
    json_extract(value, '$.id') AS id,
    json_extract(value, '$.account_id') AS account_id,
    json_extract(value, '$.source') AS source,
    json_extract(value, '$.part') AS part,
    json_extract(value, '$.external_id') AS external_id
  FROM json_each(?)
)
SELECT
  req.req_idx,
  i.id AS item_id,
  i.tier AS tier,
  i.status AS status,
  CASE WHEN (${ENDED_ROW_HOLDS_TEXT_SQL}) THEN 1 ELSE 0 END AS holds_text,
  CASE WHEN EXISTS (SELECT 1 FROM chunks c WHERE c.item_id = i.id)
    OR EXISTS (SELECT 1 FROM chunk_members cm WHERE cm.item_id = i.id)
    THEN 1 ELSE 0 END AS holds_pieces,
  CASE WHEN EXISTS (
    SELECT 1 FROM chunks c WHERE c.item_id = i.id AND c.embedding IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM chunk_members cm
    JOIN chunks c ON c.id = cm.chunk_id
    WHERE cm.item_id = i.id AND c.embedding IS NOT NULL
  ) THEN 1 ELSE 0 END AS holds_vectors,
  CASE WHEN EXISTS (
    SELECT 1 FROM names_fts_entries n WHERE n.entity_kind = 'item' AND n.entity_id = i.id
  ) OR EXISTS (
    SELECT 1 FROM chunks c JOIN chunks_fts_docsize fd ON fd.id = c.rowid WHERE c.item_id = i.id
  ) OR EXISTS (
    SELECT 1 FROM chunk_members cm
    JOIN chunks c ON c.id = cm.chunk_id
    JOIN chunks_fts_docsize fd ON fd.id = c.rowid
    WHERE cm.item_id = i.id
  ) THEN 1 ELSE 0 END AS holds_search_rows
FROM req
JOIN items i
  ON i.id = req.id
 AND i.account_id = req.account_id
 AND i.source = req.source
 AND i.part = req.part
 AND i.external_id = req.external_id`;

/** Mover-only post-import check (L0 Amendment 47 part 2): one bounded query, no text read out. */
export function handleInspectImportedItems(
  db: SqliteDatabase,
  limits: Limits,
  keys: readonly ImportedItemKey[],
): readonly (ImportedItemInspection | null)[] {
  assertWithinLimit(keys.length, 'STORE_PAGE_ROWS', limits);
  if (keys.length === 0) return [];
  const unique: {
    readonly id: string;
    readonly account_id: string;
    readonly source: string;
    readonly part: string;
    readonly external_id: string;
  }[] = [];
  const idxByKey = new Map<string, number>();
  const keyIndices: number[] = [];
  for (const key of keys) {
    const id = hashItemId(key.account_id, key.external_id);
    const part = key.part ?? 'default';
    const sig = `${id}\0${key.account_id}\0${key.source}\0${part}\0${key.external_id}`;
    let idx = idxByKey.get(sig);
    if (idx === undefined) {
      idx = unique.length;
      idxByKey.set(sig, idx);
      unique.push({
        id,
        account_id: key.account_id,
        source: key.source,
        part,
        external_id: key.external_id,
      });
    }
    keyIndices.push(idx);
  }
  const rows = db
    .prepare(INSPECT_IMPORTED_SQL, 'inspect_imported')
    .all<InspectRow>(unique.length, JSON.stringify(unique));
  const byIdx: (ImportedItemInspection | null)[] = Array.from(
    { length: unique.length },
    () => null,
  );
  for (const r of rows) {
    byIdx[Number(r.req_idx)] = {
      item_id: r.item_id,
      tier: Number(r.tier) as Level,
      status: r.status,
      holds: {
        text: Number(r.holds_text) === 1,
        pieces: Number(r.holds_pieces) === 1,
        vectors: Number(r.holds_vectors) === 1,
        search_rows: Number(r.holds_search_rows) === 1,
      },
    };
  }
  return keyIndices.map((idx) => byIdx[idx] ?? null);
}
