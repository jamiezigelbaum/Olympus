// Single owner-rule precedence resolver, shared Secret purge, and single-transaction rule mutations (Plan 3.2, R8, R40, M0-11, A5).

import { randomUUID } from 'node:crypto';
import type { UpsertOwnerRuleInput } from '../contracts/store.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level, type OwnerRule, type OwnerRuleTargetKind, type TierSource } from '../types.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import { createVectorOps, type VectorOps } from './vectors.ts';

export interface ItemRuleContext {
  readonly itemId: string; readonly accountId: string; readonly source: string; readonly parentItemId: string | null;
  readonly conversationId: string | null; readonly senderIdentityId: string | null;
  readonly folderIds: readonly string[]; readonly personIds: readonly string[]; readonly bodyHash: string | null;
}
export interface ResolvedRuleTier { readonly tier: Level; readonly tierSource: 'manual' | 'owner_rule'; }
export interface ResolvedEffectiveTier {
  readonly tier: Level; readonly tierSource: TierSource; readonly tierModel: string | null;
  readonly judgeVersion: string | null; readonly judgedHash: string | null; readonly judgedAt: number | null;
}
export interface PurgeResult { readonly hadChunks: boolean; readonly released: string[]; }
export interface RuleMutationOutcome<T> { readonly result: T; readonly vectorOps: VectorOps; readonly purgedSecret: boolean; }

const FOLDER_KINDS = "('folder','label','tag','notebook')";
const NULL_VERDICT = { tierModel: null, judgeVersion: null, judgedHash: null, judgedAt: null } as const;

const singleRule = (db: SqliteDatabase, kind: OwnerRuleTargetKind, id: string): Level | null => {
  const r = db.prepare("SELECT tier FROM owner_rules WHERE rule_kind = 'tier' AND tier IS NOT NULL AND target_kind = ? AND target_id = ?", 'rule_single').get<{ tier: number }>(kind, id);
  return r ? (Number(r.tier) as Level) : null;
};

function chainRule(db: SqliteDatabase, table: 'conversations' | 'folders', startId: string): Level | null {
  const pCol = table === 'conversations' ? 'parent_conversation_id' : 'parent_folder_id';
  const kPred = table === 'conversations' ? "r.target_kind = 'conversation'" : `r.target_kind IN ${FOLDER_KINDS}`;
  const r = db.prepare(
    `WITH RECURSIVE chain(id, depth) AS (SELECT id, 0 FROM ${table} WHERE id = ? UNION ALL SELECT t.${pCol}, ch.depth + 1 FROM ${table} t JOIN chain ch ON t.id = ch.id WHERE t.${pCol} IS NOT NULL) SELECT r.tier FROM chain ch JOIN owner_rules r ON r.rule_kind = 'tier' AND r.tier IS NOT NULL AND ${kPred} AND r.target_id = ch.id ORDER BY ch.depth ASC LIMIT 1`,
    'rule_chain',
  ).get<{ tier: number }>(startId);
  return r ? (Number(r.tier) as Level) : null;
}

export function resolveParentItemRuleTier(db: SqliteDatabase, parentItemId: string | null): Level | null {
  if (!parentItemId) return null;
  const r = db.prepare(
    `WITH RECURSIVE anc(id) AS (SELECT ? UNION ALL SELECT i.parent_item_id FROM items i JOIN anc ON i.id = anc.id WHERE i.parent_item_id IS NOT NULL) SELECT MAX(r.tier) AS tier FROM anc JOIN owner_rules r ON r.rule_kind = 'tier' AND r.tier IS NOT NULL AND r.target_kind = 'item' AND r.target_id = anc.id`,
    'rule_parent_item',
  ).get<{ tier: number | null }>(parentItemId);
  return r && r.tier !== null ? (Number(r.tier) as Level) : null;
}

export function resolveOwnRuleTier(db: SqliteDatabase, ctx: Omit<ItemRuleContext, 'parentItemId' | 'bodyHash'>): ResolvedRuleTier | null {
  if (!db.prepare("SELECT 1 FROM owner_rules WHERE rule_kind = 'tier' AND tier IS NOT NULL LIMIT 1", 'rule_any').get()) return null;
  const itemTier = singleRule(db, 'item', ctx.itemId);
  if (itemTier !== null) return { tier: itemTier, tierSource: 'manual' };
  let maxGrp: Level | null = null;
  const take = (t: Level | null): void => { if (t !== null && (maxGrp === null || t > maxGrp)) maxGrp = t; };
  if (ctx.conversationId) take(chainRule(db, 'conversations', ctx.conversationId));
  for (const fid of ctx.folderIds) take(chainRule(db, 'folders', fid));
  const pids = new Set<string>(ctx.personIds);
  if (ctx.senderIdentityId) {
    const row = db.prepare('SELECT person_id FROM identities WHERE id = ?', 'rule_sender').get<{ person_id: string }>(ctx.senderIdentityId);
    if (row) pids.add(row.person_id);
  }
  for (const pid of pids) take(singleRule(db, 'person', pid));
  if (maxGrp !== null) return { tier: maxGrp, tierSource: 'owner_rule' };
  const acct = singleRule(db, 'account', ctx.accountId);
  if (acct !== null) return { tier: acct, tierSource: 'owner_rule' };
  const src = singleRule(db, 'source', ctx.source);
  return src !== null ? { tier: src, tierSource: 'owner_rule' } : null;
}

export function resolveEffectiveTierForItem(db: SqliteDatabase, ctx: ItemRuleContext): ResolvedEffectiveTier {
  const own = resolveOwnRuleTier(db, ctx);
  let base: ResolvedEffectiveTier;
  if (own) base = { tier: own.tier, tierSource: own.tierSource, ...NULL_VERDICT };
  else {
    const v = ctx.bodyHash !== null
      ? db.prepare('SELECT level, judge_version, tier_model, judged_hash, judged_at FROM item_judge_verdicts WHERE item_id = ? AND judged_hash = ?', 'rule_verdict')
          .get<{ level: Level; judge_version: string; tier_model: string; judged_hash: string; judged_at: number }>(ctx.itemId, ctx.bodyHash)
      : undefined;
    base = v
      ? { tier: Number(v.level) as Level, tierSource: 'judge', tierModel: v.tier_model, judgeVersion: v.judge_version, judgedHash: v.judged_hash, judgedAt: v.judged_at }
      : { tier: LEVEL_SECURE, tierSource: 'pending', ...NULL_VERDICT };
  }
  if (own?.tierSource === 'manual' || !ctx.parentItemId) return base;
  const pTier = resolveParentItemRuleTier(db, ctx.parentItemId);
  if (pTier !== null && (pTier > base.tier || (base.tierSource === 'pending' && pTier >= base.tier))) {
    return { tier: pTier, tierSource: 'owner_rule', ...NULL_VERDICT };
  }
  return base;
}

export function purgeDerivedForItems(db: SqliteDatabase, itemIds: readonly string[], vectorOps: VectorOps): PurgeResult {
  if (!itemIds.length) return { hadChunks: false, released: [] };
  const metaSt = db.prepare('SELECT conversation_id, COALESCE(authored_at, saved_at) AS ts FROM items WHERE id = ?', 'purge_meta');
  const directSt = db.prepare('SELECT id, media_sha256 FROM chunks WHERE item_id = ? OR last_item_id = ?', 'purge_direct');
  const stretchSt = db.prepare(
    `SELECT DISTINCT c.id, c.media_sha256 FROM chunks c WHERE c.item_id = ? OR c.last_item_id = ? OR (c.last_item_id IS NOT NULL AND EXISTS (SELECT 1 FROM items i1 JOIN items i2 ON i2.id = c.last_item_id WHERE i1.id = c.item_id AND i1.conversation_id = ? AND i2.conversation_id = ? AND (((?, ?) BETWEEN (COALESCE(i1.authored_at, i1.saved_at), i1.id) AND (COALESCE(i2.authored_at, i2.saved_at), i2.id)) OR ((?, ?) BETWEEN (COALESCE(i2.authored_at, i2.saved_at), i2.id) AND (COALESCE(i1.authored_at, i1.saved_at), i1.id)))))`,
    'purge_stretch',
  );
  const chunkIds = new Set<string>();
  const shas = new Set<string>();
  for (const id of itemIds) {
    const m = metaSt.get<{ conversation_id: string | null; ts: number }>(id);
    const rows = m?.conversation_id
      ? stretchSt.all<{ id: string; media_sha256: string | null }>(id, id, m.conversation_id, m.conversation_id, m.ts, id, m.ts, id)
      : directSt.all<{ id: string; media_sha256: string | null }>(id, id);
    for (const r of rows) { chunkIds.add(r.id); if (r.media_sha256) shas.add(r.media_sha256); }
  }
  const delCh = db.prepare('DELETE FROM chunks WHERE id = ?', 'purge_del_ch');
  for (const cid of chunkIds) { delCh.run(cid); vectorOps.deletedChunkIds.push(cid); }
  const delWf = db.prepare('DELETE FROM work_failures WHERE item_id = ?', 'purge_del_wf');
  for (const id of itemIds) { delWf.run(id); vectorOps.deletedItemIds.push(id); }
  const ref = shas.size ? db.prepare('SELECT 1 FROM chunks WHERE media_sha256 = ? LIMIT 1', 'purge_ref') : null;
  return { hadChunks: chunkIds.size > 0, released: ref ? [...shas].filter((s) => !ref.get(s)) : [] };
}

export function checkpointAfterSecretPurge(db: SqliteDatabase): void {
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch { /* reader active; next checkpoint scrubs WAL */ }
}

const activeSubtreeSql = (table: 'folders' | 'conversations'): string => {
  const pCol = table === 'folders' ? 'parent_folder_id' : 'parent_conversation_id';
  const kPred = table === 'folders' ? `r.target_kind IN ${FOLDER_KINDS}` : "r.target_kind = 'conversation'";
  return `WITH RECURSIVE active_sub(id) AS (SELECT ? UNION ALL SELECT t.id FROM ${table} t JOIN active_sub s ON t.${pCol} = s.id WHERE NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' AND r.tier IS NOT NULL AND ${kPred} AND r.target_id = t.id)) SELECT id FROM active_sub`;
};

function targetSelector(kind: OwnerRuleTargetKind, id: string): { sql: string; params: SqlParam[] } {
  if (kind === 'item') return { sql: `items.id IN (WITH RECURSIVE ch(id) AS (SELECT ? UNION ALL SELECT i.id FROM items i JOIN ch ON i.parent_item_id = ch.id) SELECT id FROM ch)`, params: [id] };
  if (kind === 'account') return { sql: 'items.account_id = ?', params: [id] };
  if (kind === 'source') return { sql: 'items.source = ?', params: [id] };
  if (kind === 'conversation') return { sql: `items.conversation_id IN (${activeSubtreeSql('conversations')})`, params: [id] };
  if (kind === 'person') {
    return { sql: '(EXISTS (SELECT 1 FROM item_people ip WHERE ip.item_id = items.id AND ip.person_id = ?) OR EXISTS (SELECT 1 FROM identities idn WHERE idn.id = items.sender_identity_id AND idn.person_id = ?))', params: [id, id] };
  }
  return { sql: `EXISTS (SELECT 1 FROM item_folders ifd WHERE ifd.item_id = items.id AND ifd.folder_id IN (${activeSubtreeSql('folders')}))`, params: [id] };
}

function narrowerGuard(db: SqliteDatabase, kind: OwnerRuleTargetKind): string {
  const parts: string[] = [];
  const has = (pred: string): boolean => Boolean(db.prepare(`SELECT 1 FROM owner_rules WHERE rule_kind = 'tier' AND tier IS NOT NULL AND ${pred} LIMIT 1`, 'rule_has').get());
  if (has("target_kind = 'item'")) parts.push("NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' AND r.tier IS NOT NULL AND r.target_kind = 'item' AND r.target_id = items.id)");
  if (kind === 'account' || kind === 'source') {
    if (has("target_kind = 'conversation'")) parts.push(`(items.conversation_id IS NULL OR items.conversation_id NOT IN (WITH RECURSIVE rc(id) AS (SELECT target_id FROM owner_rules WHERE rule_kind = 'tier' AND tier IS NOT NULL AND target_kind = 'conversation' UNION ALL SELECT c.id FROM conversations c JOIN rc ON c.parent_conversation_id = rc.id) SELECT id FROM rc))`);
    if (has(`target_kind IN ${FOLDER_KINDS}`)) parts.push(`NOT EXISTS (SELECT 1 FROM item_folders ifd WHERE ifd.item_id = items.id AND ifd.folder_id IN (WITH RECURSIVE rf(id) AS (SELECT target_id FROM owner_rules WHERE rule_kind = 'tier' AND tier IS NOT NULL AND target_kind IN ${FOLDER_KINDS} UNION ALL SELECT f.id FROM folders f JOIN rf ON f.parent_folder_id = rf.id) SELECT id FROM rf))`);
    if (has("target_kind = 'person'")) parts.push("NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' AND r.tier IS NOT NULL AND r.target_kind = 'person' AND (EXISTS (SELECT 1 FROM item_people ip WHERE ip.item_id = items.id AND ip.person_id = r.target_id) OR EXISTS (SELECT 1 FROM identities idn WHERE idn.id = items.sender_identity_id AND idn.person_id = r.target_id)))");
    if (kind === 'source' && has("target_kind = 'account'")) parts.push("NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' AND r.tier IS NOT NULL AND r.target_kind = 'account' AND r.target_id = items.account_id)");
  }
  return parts.length ? parts.join(' AND ') : '1 = 1';
}

export function recomputeItems(db: SqliteDatabase, itemIds: readonly string[], now: number, vectorOps: VectorOps): { affected: number; purgedSecret: boolean } {
  if (!itemIds.length) return { affected: 0, purgedSecret: false };
  const getSt = db.prepare("SELECT id, account_id, source, parent_item_id, conversation_id, sender_identity_id, body_hash, tier, tier_source FROM items WHERE id = ? AND status = 'live' AND tier_source != 'secret_screen'", 'rule_rec_get');
  const fSt = db.prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'rule_rec_f');
  const pSt = db.prepare('SELECT person_id FROM item_people WHERE item_id = ?', 'rule_rec_p');
  const upd = db.prepare(`UPDATE items SET tier = ?, tier_source = ?, body_text = CASE WHEN ? = ${LEVEL_SECRET} THEN NULL ELSE body_text END, tier_model = ?, judge_version = ?, judged_hash = ?, judged_at = ?, updated_at = ? WHERE id = ?`, 'rule_rec_upd');
  let affected = 0;
  const secretIds: string[] = [];
  for (const id of itemIds) {
    const r = getSt.get<{ id: string; account_id: string; source: string; parent_item_id: string | null; conversation_id: string | null; sender_identity_id: string | null; body_hash: string | null; tier: number; tier_source: TierSource }>(id);
    if (!r) continue;
    const next = resolveEffectiveTierForItem(db, {
      itemId: r.id, accountId: r.account_id, source: r.source, parentItemId: r.parent_item_id,
      conversationId: r.conversation_id, senderIdentityId: r.sender_identity_id, bodyHash: r.body_hash,
      folderIds: fSt.all<{ folder_id: string }>(r.id).map((x) => x.folder_id),
      personIds: pSt.all<{ person_id: string }>(r.id).map((x) => x.person_id),
    });
    if (r.tier !== next.tier || r.tier_source !== next.tierSource) {
      upd.run(next.tier, next.tierSource, next.tier, next.tierModel, next.judgeVersion, next.judgedHash, next.judgedAt, now, r.id);
      if (next.tier === LEVEL_SECRET) secretIds.push(r.id);
      affected += 1;
    }
  }
  if (secretIds.length) purgeDerivedForItems(db, secretIds, vectorOps);
  return { affected, purgedSecret: secretIds.length > 0 };
}

export function applyUpsertOwnerRule(db: SqliteDatabase, input: UpsertOwnerRuleInput): RuleMutationOutcome<{ readonly rule: OwnerRule; readonly affected_item_count: number }> {
  const now = Date.now();
  const vectorOps = createVectorOps();
  return db.transaction(() => {
    const prev = db.prepare('SELECT tier FROM owner_rules WHERE target_kind = ? AND target_id = ? AND rule_kind = ?', 'rule_prev').get<{ tier: number | null }>(input.target_kind, input.target_id, input.rule_kind);
    const prevTier: Level | null = prev && prev.tier !== null ? (Number(prev.tier) as Level) : null;
    const nextTier: Level | null = input.tier ?? null;
    const rule = db.prepare(
      `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json, source_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET tier = excluded.tier, value_json = excluded.value_json, source_origin = excluded.source_origin, updated_at = excluded.updated_at RETURNING *`,
      'rule_upsert',
    ).get<OwnerRule>(input.id ?? randomUUID(), input.target_kind, input.target_id, input.rule_kind, nextTier, input.value_json ?? '{}', input.source_origin, now, now)!;

    if (input.rule_kind !== 'tier' || nextTier === null) return { result: { rule, affected_item_count: 0 }, vectorOps, purgedSecret: false };
    const sel = targetSelector(input.target_kind, input.target_id);
    if (input.target_kind !== 'item' && (prevTier === null || nextTier >= prevTier) && nextTier > LEVEL_PRIVATE) {
      const whereSql = `status = 'live' AND tier_source != 'secret_screen' AND (tier < ? OR (tier = ? AND tier_source != 'owner_rule')) AND ${sel.sql} AND ${narrowerGuard(db, input.target_kind)}`;
      const whereParams: SqlParam[] = [nextTier, nextTier, ...sel.params];
      const secIds = nextTier === LEVEL_SECRET ? db.prepare(`SELECT id FROM items WHERE ${whereSql}`, 'rule_sec_ids').all<{ id: string }>(...whereParams).map((x) => x.id) : [];
      const res = db.prepare(`UPDATE items SET tier = ?, tier_source = 'owner_rule', body_text = CASE WHEN ? = ${LEVEL_SECRET} THEN NULL ELSE body_text END, updated_at = ? WHERE ${whereSql}`, 'rule_bulk_raise')
        .run(nextTier, nextTier, now, ...whereParams);
      if (secIds.length) purgeDerivedForItems(db, secIds, vectorOps);
      return { result: { rule, affected_item_count: res.changes }, vectorOps, purgedSecret: secIds.length > 0 };
    }
    const ids = db.prepare(`SELECT id FROM items WHERE status = 'live' AND tier_source != 'secret_screen' AND ${sel.sql}`, 'rule_rec_ids').all<{ id: string }>(...sel.params).map((x) => x.id);
    const rec = recomputeItems(db, ids, now, vectorOps);
    return { result: { rule, affected_item_count: rec.affected }, vectorOps, purgedSecret: rec.purgedSecret };
  })();
}

export function applyDeleteOwnerRule(db: SqliteDatabase, ruleId: string): RuleMutationOutcome<{ readonly deleted: boolean; readonly affected_item_count: number }> {
  const now = Date.now();
  const vectorOps = createVectorOps();
  return db.transaction(() => {
    const rule = db.prepare('SELECT * FROM owner_rules WHERE id = ?', 'rule_get_del').get<OwnerRule>(ruleId);
    if (!rule) return { result: { deleted: false, affected_item_count: 0 }, vectorOps, purgedSecret: false };
    db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rule_del').run(ruleId);
    if (rule.rule_kind !== 'tier') return { result: { deleted: true, affected_item_count: 0 }, vectorOps, purgedSecret: false };
    const sel = targetSelector(rule.target_kind, rule.target_id);
    const ids = db.prepare(`SELECT id FROM items WHERE status = 'live' AND tier_source != 'secret_screen' AND ${sel.sql}`, 'rule_del_ids').all<{ id: string }>(...sel.params).map((x) => x.id);
    const rec = recomputeItems(db, ids, now, vectorOps);
    return { result: { deleted: true, affected_item_count: rec.affected }, vectorOps, purgedSecret: rec.purgedSecret };
  })();
}
