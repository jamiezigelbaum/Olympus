// Single write transaction entered by typed Store methods (Plan 3.2, R8, P10, freeze review A.1-A.6, Amendments 2/4/5).

import { randomUUID } from 'node:crypto';
import type { SecretScreen } from '../contracts/secret-screen.ts';
import type {
  ImportSettledItemInput, RecordExtractResultInput, RecordJudgeVerdictInput, RecordJudgeVerdictResult,
  ReplaceChunksInput, ReplaceChunksResult, RescreenItemResult, UpsertChunkInput, UpsertItemInput, UpsertItemResult,
} from '../contracts/store.ts';
import {
  LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type ExtractStatus, type Item, type ItemPersonRole,
  type ItemStatus, type Level, type TierSource,
} from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { hashItemId, parseJsonObject, sha256Text, validateChunkOffsets } from './helpers.ts';
import {
  checkpointAfterSecretPurge, purgeDerivedForItems, recomputeItems,
  resolveEffectiveTierForItem, resolveOwnRuleTier, resolveParentItemRuleTier,
} from './rules.ts';
import { createVectorOps, resolveChunkMemberItemIds, type VectorOps } from './vectors.ts';

type DbItemRow = Omit<Item, 'is_from_me' | 'saved_at_estimated' | 'extract_partial'> & {
  readonly is_from_me: number; readonly saved_at_estimated: number; readonly extract_partial: number;
};
export type ItemWriteCommand =
  | { readonly kind: 'upsert'; readonly input: UpsertItemInput }
  | { readonly kind: 'extract'; readonly input: RecordExtractResultInput }
  | { readonly kind: 'import_settled'; readonly input: ImportSettledItemInput }
  | { readonly kind: 'verdict'; readonly input: RecordJudgeVerdictInput }
  | { readonly kind: 'replace_chunks'; readonly input: ReplaceChunksInput }
  | { readonly kind: 'rescreen'; readonly itemId: string };

function syncChunks(
  db: SqliteDatabase, itemId: string, bodyText: string | null, chunks: readonly UpsertChunkInput[] | null, now: number, vectorOps: VectorOps,
): { readonly hadChunks: boolean; readonly released: string[] } {
  if (chunks !== null) validateChunkOffsets(chunks, bodyText);
  const prev = db.prepare('SELECT id, media_sha256 FROM chunks WHERE item_id = ?', 'write_prev_ch').all<{ id: string; media_sha256: string | null }>(itemId);
  const prevShas = [...new Set(prev.map((r) => r.media_sha256).filter((s): s is string => s !== null))];
  const del = db.prepare('DELETE FROM chunks WHERE item_id = ?', 'write_del_chunks').run(itemId);
  for (const r of prev) vectorOps.deletedChunkIds.push(r.id);
  if (del.changes > 0 || chunks !== null) vectorOps.deletedItemIds.push(itemId);
  if (chunks?.length) {
    const ins = db.prepare(`INSERT INTO chunks(id, item_id, last_item_id, chunk_index, start_char, end_char, heading, text, text_hash, media_path, media_sha256, embedding, embedding_model, embedding_dim, index_version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, 'write_ins_chunk');
    for (const c of chunks) {
      const cid = c.id ?? randomUUID();
      const emb = c.embedding ?? null;
      ins.run(cid, itemId, c.last_item_id ?? null, c.chunk_index, c.start_char, c.end_char, c.heading ?? null, c.text, c.text_hash, c.media_path ?? null, c.media_sha256 ?? null, emb, c.embedding_model ?? null, c.embedding_dim ?? null, c.index_version, now);
      if (emb && emb.byteLength > 0) {
        const eff = db.prepare('SELECT is_live, effective_tier FROM chunk_effective_levels WHERE chunk_id = ?', 'write_ch_eff').get<{ is_live: number; effective_tier: number }>(cid);
        if (!eff || (eff.is_live === 1 && eff.effective_tier !== LEVEL_SECRET)) {
          vectorOps.upserted.push({
            entry: { chunk_id: cid, item_id: itemId, vector: new Float32Array(emb.buffer.slice(emb.byteOffset, emb.byteOffset + emb.byteLength)), index_version: c.index_version },
            memberItemIds: c.last_item_id ? resolveChunkMemberItemIds(db, itemId, c.last_item_id) : [itemId],
          });
        }
      }
    }
  }
  const ref = prevShas.length ? db.prepare('SELECT 1 FROM chunks WHERE media_sha256 = ? LIMIT 1', 'write_media_ref') : null;
  return { hadChunks: del.changes > 0, released: ref ? prevShas.filter((s) => !ref.get(s)) : [] };
}

function propagateParentChanges(db: SqliteDatabase, rootId: string, convId: string | null, folderIds: readonly string[], now: number, vectorOps: VectorOps): boolean {
  const chSt = db.prepare(`SELECT c.id, c.conversation_id, ci.follows_conv, ci.follows_folders FROM items c JOIN child_inheritance ci ON ci.item_id = c.id WHERE c.parent_item_id = ? AND c.status = 'live'`, 'prop_children');
  const updConv = db.prepare('UPDATE items SET conversation_id = ?, updated_at = ? WHERE id = ?', 'prop_conv');
  const delF = db.prepare('DELETE FROM item_folders WHERE item_id = ?', 'prop_del_f');
  const insF = db.prepare('INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at) VALUES (?, ?, ?)', 'prop_ins_f');
  const fGet = db.prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'prop_fget');
  const queue: { id: string; conv: string | null; folders: readonly string[] }[] = [{ id: rootId, conv: convId, folders: folderIds }];
  const recomputeIds: string[] = [];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const ch of chSt.all<{ id: string; conversation_id: string | null; follows_conv: number; follows_folders: number }>(cur.id)) {
      if (!ch.follows_conv && !ch.follows_folders) continue;
      if (ch.follows_conv) updConv.run(cur.conv, now, ch.id);
      if (ch.follows_folders) { delF.run(ch.id); for (const fid of cur.folders) insF.run(ch.id, fid, now); }
      recomputeIds.push(ch.id);
      queue.push({ id: ch.id, conv: ch.follows_conv ? cur.conv : ch.conversation_id, folders: ch.follows_folders ? cur.folders : fGet.all<{ folder_id: string }>(ch.id).map((r) => r.folder_id) });
    }
  }
  return recomputeIds.length ? recomputeItems(db, recomputeIds, now, vectorOps).purgedSecret : false;
}

function writeItemContent(
  db: SqliteDatabase, secretScreen: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'upsert' | 'extract' | 'import_settled' }>, vectorOps: VectorOps,
): { readonly result: UpsertItemResult; readonly purgedSecret: boolean } {
  const now = Date.now();
  const isExt = cmd.kind === 'extract';
  const isImp = cmd.kind === 'import_settled';
  const itemId = isExt ? cmd.input.item_id : hashItemId(cmd.input.account_id, cmd.input.external_id);
  const ex = db.prepare('SELECT * FROM items WHERE id = ?', 'write_get_item').get<DbItemRow>(itemId);
  if (isExt && !ex) throw new Error(`Item not found: ${itemId}`);

  const u = isExt ? undefined : cmd.input;
  const pick = <T>(v: T | undefined, fb: T): T => (v !== undefined ? v : fb);
  const parentItemId = pick(u?.parent_item_id, ex?.parent_item_id ?? null);
  const parent = !isExt && parentItemId
    ? db.prepare('SELECT id, conversation_id, sender_identity_id, is_from_me, authored_at, saved_at, saved_at_estimated FROM items WHERE id = ?', 'write_get_parent')
        .get<{ id: string; conversation_id: string | null; sender_identity_id: string | null; is_from_me: number; authored_at: number | null; saved_at: number; saved_at_estimated: number }>(parentItemId)
    : undefined;
  if (!isExt && parentItemId && !parent) throw new Error(`Parent item not found: ${parentItemId}`);

  const exInh = !isExt && ex && parent
    ? db.prepare('SELECT follows_conv, follows_folders FROM child_inheritance WHERE item_id = ?', 'write_get_inh').get<{ follows_conv: number; follows_folders: number }>(itemId)
    : undefined;
  const followsConv = !parent ? 0 : !ex ? (u?.conversation_id == null ? 1 : 0) : u?.conversation_id !== undefined ? (u.conversation_id === null ? 1 : 0) : (exInh?.follows_conv ?? 0);
  const followsFolders = !parent ? 0 : !ex ? (!u?.folder_ids?.length ? 1 : 0) : u?.folder_ids !== undefined ? (u.folder_ids.length === 0 ? 1 : 0) : (exInh?.follows_folders ?? 0);

  const accountId = u ? u.account_id : ex!.account_id;
  const source = u ? u.source : ex!.source;
  const externalId = u ? u.external_id : ex!.external_id;
  const convId = followsConv && parent ? parent.conversation_id : pick(u?.conversation_id, ex?.conversation_id ?? null);
  const senderId = u?.sender_identity_id !== undefined ? u.sender_identity_id : (ex ? ex.sender_identity_id : (parent?.sender_identity_id ?? null));
  const isFromMe = u?.is_from_me !== undefined ? (u.is_from_me ? 1 : 0) : ex ? ex.is_from_me : (u?.sender_identity_id != null ? 0 : (parent?.is_from_me ?? 0));
  const rawTitle = pick(u?.title, ex?.title ?? null);
  const authoredAt = u?.authored_at !== undefined ? u.authored_at : (ex ? ex.authored_at : (parent?.authored_at ?? null));
  const savedAt = ex ? ex.saved_at : (u?.saved_at ?? parent?.saved_at ?? now);
  const savedAtEstimated = u?.saved_at_estimated !== undefined ? (u.saved_at_estimated ? 1 : 0) : ex ? ex.saved_at_estimated : (parent?.saved_at_estimated ?? 0);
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

  const folderIds = followsFolders && parent
    ? db.prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'write_pf').all<{ folder_id: string }>(parent.id).map((r) => r.folder_id)
    : u?.folder_ids !== undefined ? [...u.folder_ids]
    : ex ? db.prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'write_f').all<{ folder_id: string }>(itemId).map((r) => r.folder_id) : [];

  let writePeople: { person_id: string; role: ItemPersonRole }[] | undefined;
  if (!isExt && (!ex || u?.people !== undefined)) {
    const base = u?.people ? [...u.people] : [];
    if (!ex && parent) {
      const hasS = base.some((p) => p.role === 'sender');
      const hasR = base.some((p) => p.role === 'recipient');
      if (!hasS || !hasR) {
        for (const p of db.prepare("SELECT person_id, role FROM item_people WHERE item_id = ? AND role IN ('sender','recipient')", 'write_pp').all<{ person_id: string; role: ItemPersonRole }>(parent.id)) {
          if ((p.role === 'sender' && !hasS) || (p.role === 'recipient' && !hasR)) base.push(p);
        }
      }
    }
    if (u?.people !== undefined || base.length > 0) writePeople = base;
  }
  const personIds = writePeople !== undefined ? writePeople.map((p) => p.person_id)
    : ex ? db.prepare('SELECT person_id FROM item_people WHERE item_id = ?', 'write_p').all<{ person_id: string }>(itemId).map((r) => r.person_id) : [];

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
  } else if (isImp) {
    const own = resolveOwnRuleTier(db, { itemId, accountId, source, conversationId: convId, senderIdentityId: senderId, folderIds, personIds });
    const pTier = own?.tierSource === 'manual' ? null : resolveParentItemRuleTier(db, parentItemId);
    const effRule = own && pTier !== null && pTier > own.tier ? { tier: pTier, tierSource: 'owner_rule' as const } : (own ?? (pTier !== null ? { tier: pTier, tierSource: 'owner_rule' as const } : null));
    if (effRule && effRule.tier > cmd.input.settled_tier) { tier = effRule.tier; tierSource = effRule.tierSource; }
    else {
      tier = cmd.input.settled_tier; tierSource = cmd.input.settled_tier_source;
      tierModel = cmd.input.tier_model ?? null; judgeVersion = cmd.input.judge_version ?? null;
      judgedHash = cmd.input.judged_hash ?? null; judgedAt = cmd.input.judged_at ?? null;
      screenedHash = cmd.input.screened_hash ?? screenedHash;
    }
  } else {
    if (bodyChanged && ex) db.prepare('DELETE FROM item_judge_verdicts WHERE item_id = ?', 'write_clr_jv').run(itemId);
    const own = resolveOwnRuleTier(db, { itemId, accountId, source, conversationId: convId, senderIdentityId: senderId, folderIds, personIds });
    if (!own && ex && !bodyChanged && ex.tier_source !== 'owner_rule') {
      tier = ex.tier; tierSource = ex.tier_source; tierModel = ex.tier_model; judgeVersion = ex.judge_version; judgedHash = ex.judged_hash; judgedAt = ex.judged_at;
      const pTier = resolveParentItemRuleTier(db, parentItemId);
      if (pTier !== null && (pTier > tier || (tierSource === 'pending' && pTier >= tier))) { tier = pTier; tierSource = 'owner_rule'; tierModel = judgeVersion = judgedHash = judgedAt = null; }
    } else {
      const r = resolveEffectiveTierForItem(db, { itemId, accountId, source, parentItemId, conversationId: convId, senderIdentityId: senderId, folderIds, personIds, bodyHash });
      tier = r.tier; tierSource = r.tierSource; tierModel = r.tierModel; judgeVersion = r.judgeVersion; judgedHash = r.judgedHash; judgedAt = r.judgedAt;
    }
  }
  if (tier === LEVEL_SECRET) body = null;

  let prePurge: { readonly hadChunks: boolean; readonly released: string[] } | null = null;
  if (ex && (status !== 'live' || tier === LEVEL_SECRET)) {
    prePurge = purgeDerivedForItems(db, [itemId], vectorOps);
  }

  db.prepare(
    `INSERT INTO items(id, account_id, source, part, external_id, parent_item_id, conversation_id, media_kind, message_kind, title, sender_identity_id, is_from_me, forwarded_from, quoted_author, canonical_url, body_text, body_hash, authored_at, saved_at, saved_at_estimated, updated_at, status, superseded_by, deleted_at, tier, tier_source, tier_model, judge_version, judged_hash, judged_at, screened_hash, extract_status, extract_partial, extract_model, extract_error, metadata_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET part = excluded.part, parent_item_id = excluded.parent_item_id, conversation_id = excluded.conversation_id, media_kind = excluded.media_kind, message_kind = excluded.message_kind, title = excluded.title, sender_identity_id = excluded.sender_identity_id, is_from_me = excluded.is_from_me, forwarded_from = excluded.forwarded_from, quoted_author = excluded.quoted_author, canonical_url = excluded.canonical_url, body_text = excluded.body_text, body_hash = excluded.body_hash, authored_at = excluded.authored_at, saved_at_estimated = excluded.saved_at_estimated, updated_at = excluded.updated_at, status = excluded.status, superseded_by = excluded.superseded_by, deleted_at = excluded.deleted_at, tier = excluded.tier, tier_source = excluded.tier_source, tier_model = excluded.tier_model, judge_version = excluded.judge_version, judged_hash = excluded.judged_hash, judged_at = excluded.judged_at, screened_hash = excluded.screened_hash, extract_status = excluded.extract_status, extract_partial = excluded.extract_partial, extract_model = excluded.extract_model, extract_error = excluded.extract_error, metadata_json = excluded.metadata_json`,
    'write_upsert_item',
  ).run(
    itemId, accountId, source, u?.part ?? ex?.part ?? 'default', externalId, parentItemId, convId, u ? u.media_kind : ex!.media_kind, u?.message_kind ?? ex?.message_kind ?? 'message',
    title, senderId, isFromMe, pick(u?.forwarded_from, ex?.forwarded_from ?? null), pick(u?.quoted_author, ex?.quoted_author ?? null), pick(u?.canonical_url, ex?.canonical_url ?? null),
    body, bodyHash, authoredAt, savedAt, savedAtEstimated, now, status, pick(u?.superseded_by, ex?.superseded_by ?? null), pick(u?.deleted_at, ex?.deleted_at ?? null),
    tier, tierSource, tierModel, judgeVersion, judgedHash, judgedAt, screenedHash, extractStatus, extractPartial,
    pick(isExt ? cmd.input.extract_model : u?.extract_model, ex?.extract_model ?? null), pick(isExt ? cmd.input.extract_error : u?.extract_error, ex?.extract_error ?? null), metaJson,
  );

  if (
    isImp &&
    cmd.input.settled_tier_source === 'judge' &&
    (cmd.input.settled_tier === LEVEL_PRIVATE || cmd.input.settled_tier === LEVEL_SECURE) &&
    (cmd.input.judged_hash ?? bodyHash)
  ) {
    db.prepare(
      'INSERT OR REPLACE INTO item_judge_verdicts(item_id, judged_hash, level, judge_version, tier_model, judged_at) VALUES (?, ?, ?, ?, ?, ?)',
      'write_imp_jv',
    ).run(
      itemId,
      cmd.input.judged_hash ?? bodyHash!,
      cmd.input.settled_tier,
      cmd.input.judge_version ?? '',
      cmd.input.tier_model ?? '',
      cmd.input.judged_at ?? now,
    );
  }
  if (!isExt && parent) db.prepare('INSERT OR REPLACE INTO child_inheritance(item_id, follows_conv, follows_folders) VALUES (?, ?, ?)', 'write_inh').run(itemId, followsConv, followsFolders);
  if (convId && status === 'live') db.prepare('UPDATE conversations SET last_item_at = MAX(COALESCE(last_item_at, 0), ?) WHERE id = ?', 'write_conv_ts').run(authoredAt ?? savedAt, convId);
  if (!isExt && (u?.folder_ids !== undefined || followsFolders === 1)) {
    if (ex) db.prepare('DELETE FROM item_folders WHERE item_id = ?', 'write_clr_f').run(itemId);
    const ins = db.prepare('INSERT OR IGNORE INTO item_folders(item_id, folder_id, added_at) VALUES (?, ?, ?)', 'write_ins_f');
    for (const fid of folderIds) ins.run(itemId, fid, now);
  }
  if (writePeople !== undefined) {
    if (ex) db.prepare('DELETE FROM item_people WHERE item_id = ?', 'write_clr_p').run(itemId);
    const ins = db.prepare('INSERT OR IGNORE INTO item_people(item_id, person_id, role, created_at) VALUES (?, ?, ?, ?)', 'write_ins_p');
    for (const p of writePeople) ins.run(itemId, p.person_id, p.role, now);
  }
  if (u?.reply_to_external_ids !== undefined) {
    const findDst = db.prepare('SELECT id FROM items WHERE account_id = ? AND external_id = ?', 'write_find_dst');
    const insEdge = db.prepare(`INSERT INTO edges(src_id, account_id, dst_external_id, dst_id, kind, created_at) VALUES (?, ?, ?, ?, 'replies_to', ?) ON CONFLICT(src_id, dst_external_id, kind) DO UPDATE SET dst_id = COALESCE(excluded.dst_id, edges.dst_id)`, 'write_edge');
    for (const dstExt of u.reply_to_external_ids) insEdge.run(itemId, accountId, dstExt, findDst.get<{ id: string }>(accountId, dstExt)?.id ?? null, now);
  }
  db.prepare('UPDATE edges SET dst_id = ? WHERE account_id = ? AND dst_external_id = ? AND dst_id IS NULL', 'write_backfill_edges').run(itemId, accountId, externalId);
  if (isExt && (extractStatus === 'ready' || extractStatus === 'skipped')) db.prepare("DELETE FROM work_failures WHERE item_id = ? AND stage = 'extract'", 'write_clr_ext_wf').run(itemId);

  let chunksReplaced = false;
  let purgedDerived = false;
  let purgedSecret = tier === LEVEL_SECRET;
  let releasedMedia: string[] = [];
  if (status !== 'live' || tier === LEVEL_SECRET) {
    const p = prePurge ?? purgeDerivedForItems(db, [itemId], vectorOps);
    purgedDerived = p.hadChunks || Boolean(cmd.input.chunks?.length) || tier === LEVEL_SECRET;
    releasedMedia = p.released;
  } else if (cmd.input.chunks !== undefined) {
    releasedMedia = syncChunks(db, itemId, body, cmd.input.chunks, now, vectorOps).released;
    chunksReplaced = true;
  } else if (bodyChanged && ex) {
    const p = syncChunks(db, itemId, null, null, now, vectorOps);
    purgedDerived = p.hadChunks;
    releasedMedia = p.released;
  }
  if (!isExt && ex && (ex.conversation_id !== convId || u?.folder_ids !== undefined)) {
    if (propagateParentChanges(db, itemId, convId, folderIds, now, vectorOps)) purgedSecret = true;
  }

  return {
    result: { item_id: itemId, tier, tier_source: tierSource, saved_at: savedAt, body_hash: bodyHash, screened_hash: screenedHash, secret_detected: secretDetected, created: !ex, body_changed: bodyChanged, chunks_replaced: chunksReplaced, purged_derived: purgedDerived, released_media_sha256s: releasedMedia },
    purgedSecret,
  };
}

/** Single internal write transaction entry point (freeze review A.6). Applies vector cache mutations only after commit. */
export function runItemWrite(db: SqliteDatabase, s: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'upsert' | 'extract' | 'import_settled' }>, onVec?: (ops: VectorOps) => void): UpsertItemResult;
export function runItemWrite(db: SqliteDatabase, s: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'verdict' }>, onVec?: (ops: VectorOps) => void): RecordJudgeVerdictResult;
export function runItemWrite(db: SqliteDatabase, s: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'replace_chunks' }>, onVec?: (ops: VectorOps) => void): ReplaceChunksResult;
export function runItemWrite(db: SqliteDatabase, s: SecretScreen, cmd: Extract<ItemWriteCommand, { kind: 'rescreen' }>, onVec?: (ops: VectorOps) => void): RescreenItemResult;
export function runItemWrite(
  db: SqliteDatabase, secretScreen: SecretScreen, cmd: ItemWriteCommand, onVec?: (ops: VectorOps) => void,
): UpsertItemResult | RecordJudgeVerdictResult | ReplaceChunksResult | RescreenItemResult {
  const vectorOps = createVectorOps();
  const outcome = db.transaction((): { readonly result: UpsertItemResult | RecordJudgeVerdictResult | ReplaceChunksResult | RescreenItemResult; readonly purgedSecret: boolean } => {
    if (cmd.kind === 'verdict') {
      const ex = db.prepare('SELECT id, status, tier, tier_source, body_hash FROM items WHERE id = ?', 'verdict_get')
        .get<{ id: string; status: ItemStatus; tier: Level; tier_source: TierSource; body_hash: string | null }>(cmd.input.item_id);
      if (!ex) throw new Error(`Item not found: ${cmd.input.item_id}`);
      const ok = (cmd.input.level === LEVEL_PRIVATE || cmd.input.level === LEVEL_SECURE) && ex.status === 'live' && ex.tier !== LEVEL_SECRET && ex.tier_source === 'pending' && ex.body_hash !== null && ex.body_hash === cmd.input.judged_hash;
      if (!ok) return { result: { applied: false, item_id: ex.id, tier: ex.tier, tier_source: ex.tier_source }, purgedSecret: false };
      const now = Date.now();
      const judgedAt = cmd.input.judged_at ?? now;
      db.prepare(`UPDATE items SET tier = ?, tier_source = 'judge', tier_model = ?, judge_version = ?, judged_hash = ?, judged_at = ?, updated_at = ? WHERE id = ?`, 'verdict_apply')
        .run(cmd.input.level, cmd.input.model, cmd.input.judge_version, cmd.input.judged_hash, judgedAt, now, ex.id);
      db.prepare('INSERT OR REPLACE INTO item_judge_verdicts(item_id, judged_hash, level, judge_version, tier_model, judged_at) VALUES (?, ?, ?, ?, ?, ?)', 'verdict_jv')
        .run(ex.id, cmd.input.judged_hash, cmd.input.level, cmd.input.judge_version, cmd.input.model, judgedAt);
      db.prepare("DELETE FROM work_failures WHERE item_id = ? AND stage = 'judge'", 'verdict_clr_wf').run(ex.id);
      return { result: { applied: true, item_id: ex.id, tier: cmd.input.level, tier_source: 'judge' }, purgedSecret: false };
    }
    if (cmd.kind === 'replace_chunks') {
      const ex = db.prepare('SELECT id, status, tier, body_hash, body_text FROM items WHERE id = ?', 'chunks_get')
        .get<{ id: string; status: ItemStatus; tier: Level; body_hash: string | null; body_text: string | null }>(cmd.input.item_id);
      if (!ex || ex.status !== 'live' || ex.tier === LEVEL_SECRET || ex.body_hash !== cmd.input.expected_body_hash) {
        return { result: { applied: false, released_media_sha256s: [] }, purgedSecret: false };
      }
      return { result: { applied: true, released_media_sha256s: syncChunks(db, ex.id, ex.body_text, cmd.input.chunks, Date.now(), vectorOps).released }, purgedSecret: false };
    }
    if (cmd.kind === 'rescreen') {
      const ex = db.prepare('SELECT * FROM items WHERE id = ?', 'rescreen_get').get<DbItemRow>(cmd.itemId);
      if (!ex || ex.status !== 'live' || ex.tier === LEVEL_SECRET) {
        return { result: { applied: false, item_id: cmd.itemId, tier: ex ? (Number(ex.tier) as Level) : LEVEL_SECURE, tier_source: ex?.tier_source ?? 'pending', screened_hash: ex?.screened_hash ?? null, secret_detected: false, purged_derived: false, released_media_sha256s: [] }, purgedSecret: false };
      }
      const now = Date.now();
      const nextScreened = ex.body_hash ?? ex.screened_hash ?? null;
      const scr = secretScreen.screen({ title: ex.title, body_text: ex.body_text, metadata: parseJsonObject(ex.metadata_json) });
      if (scr.secret_detected) {
        db.prepare(`UPDATE items SET tier = ${LEVEL_SECRET}, tier_source = 'secret_screen', body_text = NULL, title = ?, metadata_json = ?, screened_hash = ?, tier_model = NULL, judge_version = NULL, judged_hash = NULL, judged_at = NULL, updated_at = ? WHERE id = ?`, 'rescreen_hit')
          .run(scr.masked_title, scr.masked_metadata ? JSON.stringify(scr.masked_metadata) : '{}', nextScreened, now, ex.id);
        const p = purgeDerivedForItems(db, [ex.id], vectorOps);
        return { result: { applied: true, item_id: ex.id, tier: LEVEL_SECRET, tier_source: 'secret_screen', screened_hash: nextScreened, secret_detected: true, purged_derived: true, released_media_sha256s: p.released }, purgedSecret: true };
      }
      db.prepare('UPDATE items SET screened_hash = ?, updated_at = ? WHERE id = ?', 'rescreen_clean').run(nextScreened, now, ex.id);
      db.prepare("DELETE FROM work_failures WHERE item_id = ? AND stage = 'screen'", 'rescreen_clr_wf').run(ex.id);
      return { result: { applied: true, item_id: ex.id, tier: Number(ex.tier) as Level, tier_source: ex.tier_source, screened_hash: nextScreened, secret_detected: false, purged_derived: false, released_media_sha256s: [] }, purgedSecret: false };
    }
    return writeItemContent(db, secretScreen, cmd, vectorOps);
  })();
  onVec?.(vectorOps);
  if (outcome.purgedSecret) checkpointAfterSecretPurge(db);
  return outcome.result;
}
