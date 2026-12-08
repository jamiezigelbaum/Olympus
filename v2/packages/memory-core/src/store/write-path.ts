// Single write transaction entered by typed Store methods (Plan 3.2, R8, P10, freeze review A.1-A.6).

import { randomUUID } from 'node:crypto';
import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportSettledItemInput, RecordExtractResultInput, RecordJudgeVerdictInput, RecordJudgeVerdictResult,
  ReplaceChunksInput, ReplaceChunksResult, UpsertChunkInput, UpsertItemInput, UpsertItemResult,
} from '../contracts/store.ts';
import type { VectorEntry } from '../contracts/vector-index.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type ExtractStatus, type Item, type ItemStatus, type Level, type TierSource } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { hashItemId, parseJsonObject, sha256Text, validateChunkOffsets } from './helpers.ts';
import { resolveRuleTierForItem } from './rules.ts';

export interface WriteVectorSync {
  onUpsertVectors(entries: readonly VectorEntry[]): void;
  onDeleteItemVectors(itemIds: readonly string[]): void;
}
type DbItemRow = Omit<Item, 'is_from_me' | 'saved_at_estimated' | 'extract_partial'> & {
  readonly is_from_me: number; readonly saved_at_estimated: number; readonly extract_partial: number;
};
export type ItemWriteCommand =
  | { readonly kind: 'upsert'; readonly input: UpsertItemInput }
  | { readonly kind: 'extract'; readonly input: RecordExtractResultInput }
  | { readonly kind: 'import_settled'; readonly input: ImportSettledItemInput }
  | { readonly kind: 'verdict'; readonly input: RecordJudgeVerdictInput }
  | { readonly kind: 'replace_chunks'; readonly input: ReplaceChunksInput };

function syncChunks(
  db: SqliteDatabase, itemId: string, bodyText: string | null, chunks: readonly UpsertChunkInput[] | null, now: number, vs?: WriteVectorSync,
): { readonly hadChunks: boolean; readonly released: string[] } {
  if (chunks !== null) validateChunkOffsets(chunks, bodyText);
  const prevShas = db.prepare('SELECT DISTINCT media_sha256 FROM chunks WHERE item_id = ? AND media_sha256 IS NOT NULL', 'write_shas')
    .all<{ media_sha256: string }>(itemId).map((r) => r.media_sha256);
  const del = db.prepare('DELETE FROM chunks WHERE item_id = ?', 'write_del_chunks').run(itemId);
  if ((del.changes > 0 || chunks !== null) && vs) vs.onDeleteItemVectors([itemId]);
  if (chunks?.length) {
    const ins = db.prepare(
      `INSERT INTO chunks(id, item_id, last_item_id, chunk_index, start_char, end_char, heading, text, text_hash, media_path, media_sha256, embedding, embedding_model, embedding_dim, index_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      'write_ins_chunk',
    );
    const vecs: VectorEntry[] = [];
    for (const c of chunks) {
      const cid = c.id ?? randomUUID();
      const emb = c.embedding ?? null;
      ins.run(cid, itemId, c.last_item_id ?? null, c.chunk_index, c.start_char, c.end_char, c.heading ?? null,
        c.text, c.text_hash, c.media_path ?? null, c.media_sha256 ?? null, emb, c.embedding_model ?? null, c.embedding_dim ?? null, c.index_version, now);
      if (emb && emb.byteLength > 0 && vs) {
        vecs.push({ chunk_id: cid, item_id: itemId, vector: new Float32Array(emb.buffer.slice(emb.byteOffset, emb.byteOffset + emb.byteLength)), index_version: c.index_version });
      }
    }
    if (vecs.length && vs) vs.onUpsertVectors(vecs);
  }
  const ref = prevShas.length ? db.prepare('SELECT 1 FROM chunks WHERE media_sha256 = ? LIMIT 1', 'write_media_ref') : null;
  return { hadChunks: del.changes > 0, released: ref ? prevShas.filter((s) => !ref.get(s)) : [] };
}

interface BatchHints { readonly hasTierRules?: boolean; readonly hasUnresolvedEdges?: boolean; }

function writeItemContent(
  db: SqliteDatabase, secretScreen: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'upsert' | 'extract' | 'import_settled' }>, vs?: WriteVectorSync, hints?: BatchHints,
): UpsertItemResult {
  const now = Date.now();
  const isExt = cmd.kind === 'extract';
  const isImp = cmd.kind === 'import_settled';
  const itemId = isExt ? cmd.input.item_id : hashItemId(cmd.input.account_id, cmd.input.external_id);
  const ex = db.prepare('SELECT * FROM items WHERE id = ?', 'write_get_item').get<DbItemRow>(itemId);
  if (isExt && !ex) throw new Error(`Item not found: ${itemId}`);

  const u = isExt ? undefined : cmd.input;
  const pick = <T>(v: T | undefined, fb: T): T => (v !== undefined ? v : fb);
  const accountId = u ? u.account_id : ex!.account_id;
  const source = u ? u.source : ex!.source;
  const externalId = u ? u.external_id : ex!.external_id;
  const convId = pick(u?.conversation_id, ex?.conversation_id ?? null);
  const senderId = pick(u?.sender_identity_id, ex?.sender_identity_id ?? null);
  const rawTitle = pick(u?.title, ex?.title ?? null);
  const authoredAt = pick(u?.authored_at, ex?.authored_at ?? null);
  const savedAt = ex ? ex.saved_at : (u?.saved_at ?? now);
  const status: ItemStatus = u?.status ?? ex?.status ?? 'live';
  const rawMeta = u?.metadata_json ?? ex?.metadata_json ?? '{}';
  const extractStatus: ExtractStatus = isExt ? cmd.input.extract_status : (u?.extract_status ?? ex?.extract_status ?? 'pending');
  const extractPartial = isExt
    ? (cmd.input.extract_partial !== undefined ? (cmd.input.extract_partial ? 1 : 0) : ex!.extract_partial)
    : (u?.extract_partial !== undefined ? (u.extract_partial ? 1 : 0) : (ex?.extract_partial ?? 0));
  const candBody = pick(cmd.input.body_text, ex?.body_text ?? null);
  const bodyHash = cmd.input.body_hash !== undefined ? cmd.input.body_hash
    : cmd.input.body_text !== undefined ? (cmd.input.body_text !== null ? sha256Text(cmd.input.body_text) : null) : (ex?.body_hash ?? null);
  const bodyChanged = ex ? ex.body_hash !== bodyHash : bodyHash !== null;

  const folderIds = u?.folder_ids !== undefined ? [...u.folder_ids]
    : ex ? db.prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'write_f').all<{ folder_id: string }>(itemId).map((r) => r.folder_id) : [];
  const personIds = u?.people !== undefined ? u.people.map((p) => p.person_id)
    : ex ? db.prepare('SELECT person_id FROM item_people WHERE item_id = ?', 'write_p').all<{ person_id: string }>(itemId).map((r) => r.person_id) : [];

  // 1. Secret screen (pure, synchronous, inside tx).
  const scr = secretScreen.screen({ title: rawTitle, body_text: candBody, metadata: parseJsonObject(rawMeta) });
  const keepSecret = !bodyChanged && ex?.tier === LEVEL_SECRET && ex.tier_source === 'secret_screen';
  const secretDetected = scr.secret_detected || keepSecret || (isImp && cmd.input.settled_tier === LEVEL_SECRET);

  let title = rawTitle;
  let metaJson = rawMeta;
  let body = candBody;
  let tier: Level = LEVEL_SECURE;
  let tierSource: TierSource = 'pending';
  let tierModel: string | null = null;
  let judgeVersion: string | null = null;
  let judgedHash: string | null = null;
  let judgedAt: number | null = null;
  let screenedHash: string | null = bodyHash ?? ex?.screened_hash ?? null;

  if (secretDetected) {
    tier = LEVEL_SECRET;
    tierSource = scr.secret_detected || keepSecret ? 'secret_screen' : (isImp ? cmd.input.settled_tier_source : 'secret_screen');
    body = null;
    if (scr.secret_detected) { title = scr.masked_title; metaJson = scr.masked_metadata ? JSON.stringify(scr.masked_metadata) : '{}'; }
  } else {
    // 2. Owner rules (manual > narrowest grouping max > account > source).
    const rule = hints?.hasTierRules === false
      ? null
      : resolveRuleTierForItem(db, { itemId, accountId, source, conversationId: convId, senderIdentityId: senderId, folderIds, personIds });
    if (isImp) {
      if (rule && rule.tier > cmd.input.settled_tier) { tier = rule.tier; tierSource = rule.tierSource; }
      else {
        tier = cmd.input.settled_tier; tierSource = cmd.input.settled_tier_source;
        tierModel = cmd.input.tier_model ?? null; judgeVersion = cmd.input.judge_version ?? null;
        judgedHash = cmd.input.judged_hash ?? null; judgedAt = cmd.input.judged_at ?? null;
        screenedHash = cmd.input.screened_hash ?? screenedHash;
      }
    } else if (rule) { tier = rule.tier; tierSource = rule.tierSource; }
    else if (ex && !bodyChanged && ex.tier_source !== 'owner_rule') {
      // 3. Unchanged when body_hash is unchanged.
      tier = ex.tier; tierSource = ex.tier_source; tierModel = ex.tier_model;
      judgeVersion = ex.judge_version; judgedHash = ex.judged_hash; judgedAt = ex.judged_at;
    }
  }
  if (tier === LEVEL_SECRET) body = null;

  db.prepare(
    `INSERT INTO items(id, account_id, source, part, external_id, parent_item_id, conversation_id, media_kind, message_kind, title, sender_identity_id, is_from_me, forwarded_from, quoted_author, canonical_url, body_text, body_hash, authored_at, saved_at, saved_at_estimated, updated_at, status, superseded_by, deleted_at, tier, tier_source, tier_model, judge_version, judged_hash, judged_at, screened_hash, extract_status, extract_partial, extract_model, extract_error, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       part = excluded.part, parent_item_id = excluded.parent_item_id, conversation_id = excluded.conversation_id, media_kind = excluded.media_kind, message_kind = excluded.message_kind, title = excluded.title, sender_identity_id = excluded.sender_identity_id, is_from_me = excluded.is_from_me, forwarded_from = excluded.forwarded_from, quoted_author = excluded.quoted_author, canonical_url = excluded.canonical_url, body_text = excluded.body_text, body_hash = excluded.body_hash, authored_at = excluded.authored_at, saved_at_estimated = excluded.saved_at_estimated, updated_at = excluded.updated_at, status = excluded.status, superseded_by = excluded.superseded_by, deleted_at = excluded.deleted_at, tier = excluded.tier, tier_source = excluded.tier_source, tier_model = excluded.tier_model, judge_version = excluded.judge_version, judged_hash = excluded.judged_hash, judged_at = excluded.judged_at, screened_hash = excluded.screened_hash, extract_status = excluded.extract_status, extract_partial = excluded.extract_partial, extract_model = excluded.extract_model, extract_error = excluded.extract_error, metadata_json = excluded.metadata_json`,
    'write_upsert_item',
  ).run(
    itemId, accountId, source, u?.part ?? ex?.part ?? 'default', externalId,
    pick(u?.parent_item_id, ex?.parent_item_id ?? null), convId, u ? u.media_kind : ex!.media_kind,
    u?.message_kind ?? ex?.message_kind ?? 'message', title, senderId,
    u?.is_from_me !== undefined ? (u.is_from_me ? 1 : 0) : (ex?.is_from_me ?? 0),
    pick(u?.forwarded_from, ex?.forwarded_from ?? null), pick(u?.quoted_author, ex?.quoted_author ?? null),
    pick(u?.canonical_url, ex?.canonical_url ?? null), body, bodyHash, authoredAt, savedAt,
    u?.saved_at_estimated !== undefined ? (u.saved_at_estimated ? 1 : 0) : (ex?.saved_at_estimated ?? 0),
    now, status, pick(u?.superseded_by, ex?.superseded_by ?? null), pick(u?.deleted_at, ex?.deleted_at ?? null),
    tier, tierSource, tierModel, judgeVersion, judgedHash, judgedAt, screenedHash, extractStatus, extractPartial,
    pick(isExt ? cmd.input.extract_model : u?.extract_model, ex?.extract_model ?? null),
    pick(isExt ? cmd.input.extract_error : u?.extract_error, ex?.extract_error ?? null), metaJson,
  );

  if (convId && status === 'live') {
    db.prepare('UPDATE conversations SET last_item_at = MAX(COALESCE(last_item_at, 0), ?) WHERE id = ?', 'write_conv_ts').run(authoredAt ?? savedAt, convId);
  }
  if (u?.folder_ids !== undefined) {
    if (ex) db.prepare('DELETE FROM item_folders WHERE item_id = ?', 'write_clr_f').run(itemId);
    const ins = db.prepare('INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at) VALUES (?, ?, ?)', 'write_ins_f');
    for (const fid of u.folder_ids) ins.run(itemId, fid, now);
  }
  if (u?.people !== undefined) {
    if (ex) db.prepare('DELETE FROM item_people WHERE item_id = ?', 'write_clr_p').run(itemId);
    const ins = db.prepare('INSERT OR IGNORE INTO item_people(item_id, person_id, role, created_at) VALUES (?, ?, ?, ?)', 'write_ins_p');
    for (const p of u.people) ins.run(itemId, p.person_id, p.role, now);
  }
  if (u?.reply_to_external_ids !== undefined) {
    const findDst = db.prepare('SELECT id FROM items WHERE account_id = ? AND external_id = ?', 'write_find_dst');
    const insEdge = db.prepare(`INSERT INTO edges(src_id, account_id, dst_external_id, dst_id, kind, created_at) VALUES (?, ?, ?, ?, 'replies_to', ?) ON CONFLICT(src_id, dst_external_id, kind) DO UPDATE SET dst_id = COALESCE(excluded.dst_id, edges.dst_id)`, 'write_edge');
    for (const dstExt of u.reply_to_external_ids) insEdge.run(itemId, accountId, dstExt, findDst.get<{ id: string }>(accountId, dstExt)?.id ?? null, now);
  }
  if (hints?.hasUnresolvedEdges !== false) {
    db.prepare('UPDATE edges SET dst_id = ? WHERE account_id = ? AND dst_external_id = ? AND dst_id IS NULL', 'write_backfill_edges').run(itemId, accountId, externalId);
  }
  if (isExt && (extractStatus === 'ready' || extractStatus === 'skipped')) {
    db.prepare("DELETE FROM work_failures WHERE item_id = ? AND stage = 'extract'", 'write_clr_ext_wf').run(itemId);
  }

  let chunksReplaced = false;
  let purgedDerived = false;
  let releasedMedia: string[] = [];
  if (status !== 'live' || tier === LEVEL_SECRET) {
    const p = syncChunks(db, itemId, null, null, now, vs);
    purgedDerived = p.hadChunks || Boolean(cmd.input.chunks?.length) || tier === LEVEL_SECRET;
    releasedMedia = p.released;
    db.prepare('DELETE FROM work_failures WHERE item_id = ?', 'write_clr_wf').run(itemId);
  } else if (cmd.input.chunks !== undefined) {
    releasedMedia = syncChunks(db, itemId, body, cmd.input.chunks, now, vs).released;
    chunksReplaced = true;
  } else if (bodyChanged && ex) {
    const p = syncChunks(db, itemId, null, null, now, vs);
    purgedDerived = p.hadChunks;
    releasedMedia = p.released;
  }

  return {
    item_id: itemId, tier, tier_source: tierSource, saved_at: savedAt, body_hash: bodyHash,
    screened_hash: screenedHash, secret_detected: secretDetected, created: !ex,
    body_changed: bodyChanged, chunks_replaced: chunksReplaced, purged_derived: purgedDerived,
    released_media_sha256s: releasedMedia,
  };
}

/** Single internal write transaction entry point (freeze review A.6). */
export function runItemWrite(db: SqliteDatabase, s: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'upsert' | 'extract' | 'import_settled' }>, vs?: WriteVectorSync): UpsertItemResult;
export function runItemWrite(db: SqliteDatabase, s: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'verdict' }>, vs?: WriteVectorSync): RecordJudgeVerdictResult;
export function runItemWrite(db: SqliteDatabase, s: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'replace_chunks' }>, vs?: WriteVectorSync): ReplaceChunksResult;
export function runItemWrite(
  db: SqliteDatabase, secretScreen: SecretScreen, cmd: ItemWriteCommand, vs?: WriteVectorSync,
): UpsertItemResult | RecordJudgeVerdictResult | ReplaceChunksResult {
  return db.transaction((): UpsertItemResult | RecordJudgeVerdictResult | ReplaceChunksResult => {
    if (cmd.kind === 'verdict') {
      const ex = db.prepare('SELECT id, status, tier, tier_source, body_hash FROM items WHERE id = ?', 'verdict_get')
        .get<{ id: string; status: ItemStatus; tier: Level; tier_source: TierSource; body_hash: string | null }>(cmd.input.item_id);
      if (!ex) throw new Error(`Item not found: ${cmd.input.item_id}`);
      const ok = (cmd.input.level === LEVEL_PRIVATE || cmd.input.level === LEVEL_SECURE) &&
        ex.status === 'live' && ex.tier !== LEVEL_SECRET && ex.tier_source === 'pending' &&
        ex.body_hash !== null && ex.body_hash === cmd.input.judged_hash;
      if (!ok) return { applied: false, item_id: ex.id, tier: ex.tier, tier_source: ex.tier_source };
      const now = Date.now();
      db.prepare(`UPDATE items SET tier = ?, tier_source = 'judge', tier_model = ?, judge_version = ?, judged_hash = ?, judged_at = ?, updated_at = ? WHERE id = ?`, 'verdict_apply')
        .run(cmd.input.level, cmd.input.model, cmd.input.judge_version, cmd.input.judged_hash, cmd.input.judged_at ?? now, now, ex.id);
      db.prepare("DELETE FROM work_failures WHERE item_id = ? AND stage = 'judge'", 'verdict_clr_wf').run(ex.id);
      return { applied: true, item_id: ex.id, tier: cmd.input.level, tier_source: 'judge' };
    }
    if (cmd.kind === 'replace_chunks') {
      const ex = db.prepare('SELECT id, status, tier, body_hash, body_text FROM items WHERE id = ?', 'chunks_get')
        .get<{ id: string; status: ItemStatus; tier: Level; body_hash: string | null; body_text: string | null }>(cmd.input.item_id);
      if (!ex || ex.status !== 'live' || ex.tier === LEVEL_SECRET || ex.body_hash !== cmd.input.expected_body_hash) {
        return { applied: false, released_media_sha256s: [] };
      }
      return { applied: true, released_media_sha256s: syncChunks(db, ex.id, ex.body_text, cmd.input.chunks, Date.now(), vs).released };
    }
    return writeItemContent(db, secretScreen, cmd, vs);
  })();
}

export function runItemWriteBatch(
  db: SqliteDatabase, secretScreen: SecretScreen, inputs: readonly ImportSettledItemInput[], vs?: WriteVectorSync,
): UpsertItemResult[] {
  return db.transaction(() => {
    const hints: BatchHints = {
      hasTierRules: Boolean(db.prepare("SELECT 1 FROM owner_rules WHERE rule_kind = 'tier' AND tier IS NOT NULL LIMIT 1", 'batch_has_rules').get()),
      hasUnresolvedEdges: Boolean(db.prepare('SELECT 1 FROM edges WHERE dst_id IS NULL LIMIT 1', 'batch_has_edges').get()),
    };
    return inputs.map((input) => writeItemContent(db, secretScreen, { kind: 'import_settled', input }, vs, hints));
  })();
}
