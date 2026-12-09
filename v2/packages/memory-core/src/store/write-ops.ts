// Write-path sub-operations called inside the single write transaction of `write-path.ts`:
// edit-only text updates, judge verdict recording, hash-checked chunk replacement, and rescreen.

import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  RecordJudgeVerdictInput,
  RecordJudgeVerdictResult,
  ReplaceChunksInput,
  ReplaceChunksResult,
  RescreenItemResult,
  UpsertItemInput,
  UpsertItemResult,
} from '../contracts/store.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type ItemStatus,
  type Level,
  type TierSource,
} from '../types.ts';
import {
  deleteChunksForMembers,
  purgeDerivedForItems,
  writeChunksForItem,
  type ChunkAnchor,
} from './chunks.ts';
import type { SqliteDatabase } from './driver.ts';
import { hasOriginalsTable, originalKindFromRaw, parseJsonObject, sha256Text } from './helpers.ts';
import type { VectorOps } from './vectors.ts';
import { resolveWriteTier, type DbItemRow } from './write-helpers.ts';

const EDIT_ITEM_SQL = `UPDATE items SET
  title = ?, body_text = ?, body_hash = ?, updated_at = ?,
  tier = ?, tier_source = ?, tier_model = ?, judge_version = ?,
  judged_hash = ?, judged_at = ?, screened_hash = ?, metadata_json = ?
WHERE id = ?`;

const EDIT_ITEM_ORIG_SQL = `UPDATE items SET
  title = ?, body_text = ?, body_hash = ?, updated_at = ?,
  tier = ?, tier_source = ?, tier_model = ?, judge_version = ?,
  judged_hash = ?, judged_at = ?, screened_hash = ?, metadata_json = ?, original = ?
WHERE id = ?`;

export function writeEditExisting(
  db: SqliteDatabase,
  secretScreen: SecretScreen,
  ex: DbItemRow,
  input: UpsertItemInput,
  now: number,
  vectorOps: VectorOps,
): UpsertItemResult {
  const candBody = input.body_text !== undefined ? input.body_text : ex.body_text;
  const bodyHash =
    input.body_hash !== undefined
      ? input.body_hash
      : input.body_text !== undefined
        ? input.body_text !== null
          ? sha256Text(input.body_text)
          : null
        : ex.body_hash;
  const bodyChanged = ex.body_hash !== bodyHash;
  const rawMeta = JSON.stringify({ ...parseJsonObject(ex.metadata_json), edited_at: now });
  const folderIds = db
    .prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'write_f')
    .all<{ folder_id: string }>(ex.id)
    .map((r) => r.folder_id);
  const personIds = db
    .prepare('SELECT person_id FROM item_people WHERE item_id = ?', 'write_p')
    .all<{ person_id: string }>(ex.id)
    .map((r) => r.person_id);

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
    folderIds,
    personIds,
    rawTitle: ex.title,
    rawMeta,
    candBody,
    bodyHash,
    bodyChanged,
  });

  const nextOriginalJson =
    ex.status !== 'live' || resolved.tier === LEVEL_SECRET || input.original === null
      ? null
      : (ex.original ?? null);

  if (hasOriginalsTable(db)) {
    db.prepare(EDIT_ITEM_ORIG_SQL, 'write_edit_item_orig').run(
      resolved.title,
      resolved.body,
      bodyHash,
      now,
      resolved.tier,
      resolved.tierSource,
      resolved.tierModel,
      resolved.judgeVersion,
      resolved.judgedHash,
      resolved.judgedAt,
      resolved.screenedHash,
      resolved.metaJson,
      nextOriginalJson,
      ex.id,
    );
  } else {
    db.prepare(EDIT_ITEM_SQL, 'write_edit_item').run(
      resolved.title,
      resolved.body,
      bodyHash,
      now,
      resolved.tier,
      resolved.tierSource,
      resolved.tierModel,
      resolved.judgeVersion,
      resolved.judgedHash,
      resolved.judgedAt,
      resolved.screenedHash,
      resolved.metaJson,
      ex.id,
    );
  }

  let chunksReplaced = false;
  let purgedDerived = false;
  const releasedSet = new Set<string>();
  const anchor: ChunkAnchor = {
    id: ex.id,
    account_id: ex.account_id,
    conversation_id: ex.conversation_id,
    status: ex.status,
    tier: resolved.tier,
    body_hash: bodyHash,
    body_text: resolved.body,
  };

  if (ex.status !== 'live' || resolved.tier === LEVEL_SECRET) {
    const purged = purgeDerivedForItems(db, [ex.id], vectorOps);
    purgedDerived =
      purged.hadChunks || Boolean(input.chunks?.length) || resolved.tier === LEVEL_SECRET;
    for (const sha of purged.released) releasedSet.add(sha);
  } else if (input.chunks !== undefined) {
    if (bodyChanged) {
      const del = deleteChunksForMembers(db, [ex.id], vectorOps);
      for (const sha of del.released) releasedSet.add(sha);
    }
    const writeRes = writeChunksForItem(db, anchor, input.chunks, now, vectorOps);
    if (!writeRes.applied) {
      throw new Error(`Chunk write refused: ${writeRes.reason ?? 'member_not_eligible'}`);
    }
    for (const sha of writeRes.released) releasedSet.add(sha);
    chunksReplaced = true;
  } else {
    const del = deleteChunksForMembers(db, [ex.id], vectorOps);
    purgedDerived = del.hadChunks;
    for (const sha of del.released) releasedSet.add(sha);
  }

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
    released_media_sha256s: [...releasedSet],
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
    ex.tier !== LEVEL_SECRET &&
    ex.tier_source === 'pending' &&
    ex.body_hash !== null &&
    ex.body_hash === input.judged_hash;
  if (!ok) {
    return { applied: false, item_id: ex.id, tier: ex.tier, tier_source: ex.tier_source };
  }
  const now = Date.now();
  const judgedAt = input.judged_at ?? now;
  db.prepare(
    `UPDATE items SET tier = ?, tier_source = 'judge', tier_model = ?, judge_version = ?,
       judged_hash = ?, judged_at = ?, updated_at = ? WHERE id = ?`,
    'verdict_apply',
  ).run(input.level, input.model, input.judge_version, input.judged_hash, judgedAt, now, ex.id);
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
  input: ReplaceChunksInput,
  vectorOps: VectorOps,
): ReplaceChunksResult {
  const ex = db
    .prepare(
      'SELECT id, account_id, conversation_id, status, tier, body_hash, body_text FROM items WHERE id = ?',
      'chunks_get',
    )
    .get<ChunkAnchor>(input.item_id);
  if (!ex || ex.status !== 'live' || Number(ex.tier) === LEVEL_SECRET) {
    return { applied: false, reason: 'member_not_eligible', released_media_sha256s: [] };
  }
  if (ex.body_hash !== input.expected_body_hash) {
    return { applied: false, reason: 'stale_body', released_media_sha256s: [] };
  }
  const written = writeChunksForItem(db, ex, input.chunks, Date.now(), vectorOps);
  if (!written.applied) {
    return { applied: false, reason: written.reason, released_media_sha256s: [] };
  }
  return { applied: true, released_media_sha256s: written.released };
}

export function handleRescreen(
  db: SqliteDatabase,
  secretScreen: SecretScreen,
  itemId: string,
  vectorOps: VectorOps,
): RescreenItemResult {
  const ex = db.prepare('SELECT * FROM items WHERE id = ?', 'rescreen_get').get<DbItemRow>(itemId);
  if (!ex || ex.status !== 'live' || ex.tier === LEVEL_SECRET) {
    return {
      applied: false,
      item_id: itemId,
      tier: ex ? (Number(ex.tier) as Level) : LEVEL_SECURE,
      tier_source: ex?.tier_source ?? 'pending',
      screened_hash: ex?.screened_hash ?? null,
      secret_detected: false,
      purged_derived: false,
      released_media_sha256s: [],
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
    const origSet = hasOriginalsTable(db) ? ', original = NULL' : '';
    db.prepare(
      `UPDATE items SET tier = ${LEVEL_SECRET}, tier_source = 'secret_screen', body_text = NULL,
         title = ?, metadata_json = ?, screened_hash = ?, tier_model = NULL,
         judge_version = NULL, judged_hash = NULL, judged_at = NULL, updated_at = ?${origSet}
       WHERE id = ?`,
      'rescreen_hit',
    ).run(
      scr.masked_title,
      scr.masked_metadata ? JSON.stringify(scr.masked_metadata) : '{}',
      nextScreened,
      now,
      ex.id,
    );
    const purged = purgeDerivedForItems(db, [ex.id], vectorOps);
    return {
      applied: true,
      item_id: ex.id,
      tier: LEVEL_SECRET,
      tier_source: 'secret_screen',
      screened_hash: nextScreened,
      secret_detected: true,
      purged_derived: true,
      released_media_sha256s: purged.released,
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
    released_media_sha256s: [],
  };
}
