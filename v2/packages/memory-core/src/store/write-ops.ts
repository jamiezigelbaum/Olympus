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
  deleteChunksForItem,
  makeItemSecret,
  purgeDerivedForItem,
  resolveChunkMediaPaths,
  writeChunksForItem,
  type ChunkAnchor,
} from './chunks.ts';
import type { SqliteDatabase } from './driver.ts';
import { originalKindFromRaw, parseJsonObject, sha256Text } from './helpers.ts';
import { resolveWriteTier, type DbItemRow } from './write-helpers.ts';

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

  const resolved = resolveWriteTier({
    db,
    secretScreen,
    kind: 'upsert',
    input,
    ex,
    status: ex.status,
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

  const nextOriginalJson =
    ex.status !== 'live' || resolved.tier === LEVEL_SECRET || input.original === null
      ? null
      : (ex.original ?? null);

  db.prepare(EDIT_ITEM_SQL, 'write_edit_item').run(
    resolved.title,
    resolved.body,
    resolved.body === null ? 0 : resolved.body.length,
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

  let chunksReplaced = false;
  let purgedDerived = false;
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
    const hadChunks = purgeDerivedForItem(db, ex.id);
    purgedDerived = hadChunks || Boolean(input.chunks?.length) || resolved.tier === LEVEL_SECRET;
  } else if (input.chunks !== undefined) {
    if (bodyChanged) deleteChunksForItem(db, ex.id);
    const writeRes = writeChunksForItem(db, dataDir, limits, anchor, input.chunks, now);
    if (!writeRes.applied) {
      throw new Error(`Chunk write refused: ${writeRes.reason ?? 'member_not_eligible'}`);
    }
    chunksReplaced = true;
  } else {
    purgedDerived = deleteChunksForItem(db, ex.id);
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
  dataDir: string,
  limits: Limits,
  input: ReplaceChunksInput,
): ReplaceChunksResult {
  resolveChunkMediaPaths(dataDir, input.chunks);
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
  const written = writeChunksForItem(db, dataDir, limits, ex, input.chunks, Date.now());
  if (!written.applied) {
    return { applied: false, reason: written.reason };
  }
  return { applied: true };
}

export function handleRescreen(
  db: SqliteDatabase,
  secretScreen: SecretScreen,
  itemId: string,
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
    makeItemSecret(db, {
      itemId: ex.id,
      tierSource: 'secret_screen',
      title: scr.masked_title,
      metaJson: scr.masked_metadata ? JSON.stringify(scr.masked_metadata) : '{}',
      screenedHash: nextScreened,
      now,
    });
    return {
      applied: true,
      item_id: ex.id,
      tier: LEVEL_SECRET,
      tier_source: 'secret_screen',
      screened_hash: nextScreened,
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
