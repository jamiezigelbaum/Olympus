// Owner rule precedence resolver and single-transaction rule mutations (Plan 3.2, R8, R40, M0 test 11).

import { randomUUID } from 'node:crypto';
import type { UpsertOwnerRuleInput } from '../contracts/store.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE, type Level, type OwnerRule, type OwnerRuleTargetKind, type TierSource } from '../types.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import { placeholders } from './filters.ts';

export interface ItemRuleContext {
  readonly itemId: string;
  readonly accountId: string;
  readonly source: string;
  readonly conversationId: string | null;
  readonly senderIdentityId: string | null;
  readonly folderIds: readonly string[];
  readonly personIds: readonly string[];
}
export interface ResolvedRuleTier { readonly tier: Level; readonly tierSource: 'manual' | 'owner_rule'; }

const FOLDER_KINDS = "('folder','label','tag','notebook')";

const singleRule = (db: SqliteDatabase, kind: OwnerRuleTargetKind, id: string): Level | null => {
  const r = db.prepare("SELECT tier FROM owner_rules WHERE rule_kind = 'tier' AND tier IS NOT NULL AND target_kind = ? AND target_id = ?", 'rule_single').get<{ tier: number }>(kind, id);
  return r ? (Number(r.tier) as Level) : null;
};

function chainRule(db: SqliteDatabase, table: 'conversations' | 'folders', startId: string): Level | null {
  const pCol = table === 'conversations' ? 'parent_conversation_id' : 'parent_folder_id';
  const kPred = table === 'conversations' ? "r.target_kind = 'conversation'" : `r.target_kind IN ${FOLDER_KINDS}`;
  const r = db.prepare(
    `WITH RECURSIVE chain(id, depth) AS (
       SELECT id, 0 FROM ${table} WHERE id = ?
       UNION ALL SELECT t.${pCol}, ch.depth + 1 FROM ${table} t JOIN chain ch ON t.id = ch.id WHERE t.${pCol} IS NOT NULL
     ) SELECT r.tier FROM chain ch JOIN owner_rules r ON r.rule_kind = 'tier' AND r.tier IS NOT NULL AND ${kPred} AND r.target_id = ch.id ORDER BY ch.depth ASC LIMIT 1`,
    'rule_chain',
  ).get<{ tier: number }>(startId);
  return r ? (Number(r.tier) as Level) : null;
}

/** Precedence: manual (item) > narrowest grouping (max where several apply) > account > source. */
export function resolveRuleTierForItem(db: SqliteDatabase, ctx: ItemRuleContext): ResolvedRuleTier | null {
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

function descendants(db: SqliteDatabase, table: 'conversations' | 'folders', rootId: string): string[] {
  const pCol = table === 'conversations' ? 'parent_conversation_id' : 'parent_folder_id';
  return db.prepare(`WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT t.id FROM ${table} t JOIN sub s ON t.${pCol} = s.id) SELECT id FROM sub`, 'rule_desc')
    .all<{ id: string }>(rootId).map((r) => r.id);
}

function targetSelector(db: SqliteDatabase, kind: OwnerRuleTargetKind, id: string): { sql: string; params: SqlParam[] } {
  if (kind === 'item') return { sql: 'items.id = ?', params: [id] };
  if (kind === 'account') return { sql: 'items.account_id = ?', params: [id] };
  if (kind === 'source') return { sql: 'items.source = ?', params: [id] };
  if (kind === 'conversation') {
    const ids = descendants(db, 'conversations', id);
    return { sql: `items.conversation_id IN (${placeholders(ids.length)})`, params: ids };
  }
  if (kind === 'person') {
    return {
      sql: '(EXISTS (SELECT 1 FROM item_people ip WHERE ip.item_id = items.id AND ip.person_id = ?) OR EXISTS (SELECT 1 FROM identities idn WHERE idn.id = items.sender_identity_id AND idn.person_id = ?))',
      params: [id, id],
    };
  }
  const ids = descendants(db, 'folders', id);
  return { sql: `items.id IN (SELECT ifd.item_id FROM item_folders ifd WHERE ifd.folder_id IN (${placeholders(ids.length)}))`, params: ids };
}

function narrowerGuard(db: SqliteDatabase, kind: OwnerRuleTargetKind): string {
  if (kind === 'item') return '1 = 1';
  const parts: string[] = [];
  if (db.prepare("SELECT 1 FROM owner_rules WHERE rule_kind = 'tier' AND tier IS NOT NULL AND target_kind = 'item' LIMIT 1", 'rule_has_item').get()) {
    parts.push("NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' AND r.tier IS NOT NULL AND r.target_kind = 'item' AND r.target_id = items.id)");
  }
  if (kind === 'account' || kind === 'source') {
    parts.push(`NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' AND r.tier IS NOT NULL AND ((r.target_kind = 'conversation' AND r.target_id = items.conversation_id) OR (r.target_kind IN ${FOLDER_KINDS} AND EXISTS (SELECT 1 FROM item_folders ifd WHERE ifd.item_id = items.id AND ifd.folder_id = r.target_id)) OR (r.target_kind = 'person' AND (EXISTS (SELECT 1 FROM item_people ip WHERE ip.item_id = items.id AND ip.person_id = r.target_id) OR EXISTS (SELECT 1 FROM identities idn WHERE idn.id = items.sender_identity_id AND idn.person_id = r.target_id)))))`);
    if (kind === 'source') {
      parts.push("NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' AND r.tier IS NOT NULL AND r.target_kind = 'account' AND r.target_id = items.account_id)");
    }
  }
  return parts.length ? parts.join(' AND ') : '1 = 1';
}

function recomputeMatching(
  db: SqliteDatabase,
  kind: OwnerRuleTargetKind,
  targetId: string,
  now: number,
  onPurge?: (ids: readonly string[]) => void,
): number {
  const sel = targetSelector(db, kind, targetId);
  const rows = db.prepare(`SELECT id, account_id, source, conversation_id, sender_identity_id, tier, tier_source FROM items WHERE status = 'live' AND tier_source != 'secret_screen' AND ${sel.sql}`, 'rule_rec_sel')
    .all<{ id: string; account_id: string; source: string; conversation_id: string | null; sender_identity_id: string | null; tier: number; tier_source: TierSource }>(...sel.params);
  const fSt = db.prepare('SELECT folder_id FROM item_folders WHERE item_id = ?', 'rule_rec_f');
  const pSt = db.prepare('SELECT person_id FROM item_people WHERE item_id = ?', 'rule_rec_p');
  const upd = db.prepare(`UPDATE items SET tier = ?, tier_source = ?, body_text = CASE WHEN ? = ${LEVEL_SECRET} THEN NULL ELSE body_text END, tier_model = NULL, judge_version = NULL, judged_hash = NULL, judged_at = NULL, updated_at = ? WHERE id = ?`, 'rule_rec_upd');
  const del = db.prepare('DELETE FROM chunks WHERE item_id = ?', 'rule_rec_del');

  let affected = 0;
  const purged: string[] = [];
  for (const r of rows) {
    const res = resolveRuleTierForItem(db, {
      itemId: r.id, accountId: r.account_id, source: r.source, conversationId: r.conversation_id, senderIdentityId: r.sender_identity_id,
      folderIds: fSt.all<{ folder_id: string }>(r.id).map((x) => x.folder_id),
      personIds: pSt.all<{ person_id: string }>(r.id).map((x) => x.person_id),
    });
    const nextTier: Level = res ? res.tier : LEVEL_SECURE;
    const nextSrc: TierSource = res ? res.tierSource : 'pending';
    if (r.tier !== nextTier || r.tier_source !== nextSrc) {
      upd.run(nextTier, nextSrc, nextTier, now, r.id);
      if (nextTier === LEVEL_SECRET) { del.run(r.id); purged.push(r.id); }
      affected += 1;
    }
  }
  if (purged.length && onPurge) onPurge(purged);
  return affected;
}

export function applyUpsertOwnerRule(
  db: SqliteDatabase,
  input: UpsertOwnerRuleInput,
  onPurge?: (ids: readonly string[]) => void,
): { readonly rule: OwnerRule; readonly affected_item_count: number } {
  const now = Date.now();
  return db.transaction(() => {
    const prev = db.prepare('SELECT tier FROM owner_rules WHERE target_kind = ? AND target_id = ? AND rule_kind = ?', 'rule_prev')
      .get<{ tier: number | null }>(input.target_kind, input.target_id, input.rule_kind);
    const prevTier: Level | null = prev && prev.tier !== null ? (Number(prev.tier) as Level) : null;
    const nextTier: Level | null = input.tier ?? null;
    const rule = db.prepare(
      `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json, source_origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET
         tier = excluded.tier, value_json = excluded.value_json, source_origin = excluded.source_origin, updated_at = excluded.updated_at
       RETURNING *`,
      'rule_upsert',
    ).get<OwnerRule>(input.id ?? randomUUID(), input.target_kind, input.target_id, input.rule_kind, nextTier, input.value_json ?? '{}', input.source_origin, now, now)!;

    if (input.rule_kind !== 'tier' || nextTier === null) return { rule, affected_item_count: 0 };
    if ((prevTier === null || nextTier >= prevTier) && nextTier > LEVEL_PRIVATE) {
      const sel = targetSelector(db, input.target_kind, input.target_id);
      const nextSrc: TierSource = input.target_kind === 'item' ? 'manual' : 'owner_rule';
      const whereSql = `status = 'live' AND tier_source != 'secret_screen' AND (tier < ? OR (tier = ? AND tier_source != ?)) AND ${sel.sql} AND ${narrowerGuard(db, input.target_kind)}`;
      const whereParams: SqlParam[] = [nextTier, nextTier, nextSrc, ...sel.params];
      if (nextTier === LEVEL_SECRET) {
        if (onPurge) {
          const ids = db.prepare(`SELECT id FROM items WHERE ${whereSql}`, 'rule_sec_ids').all<{ id: string }>(...whereParams);
          if (ids.length) onPurge(ids.map((x) => x.id));
        }
        db.prepare(`DELETE FROM chunks WHERE item_id IN (SELECT id FROM items WHERE ${whereSql})`, 'rule_sec_ch').run(...whereParams);
      }
      const res = db.prepare(
        `UPDATE items SET tier = ?, tier_source = ?, body_text = CASE WHEN ? = ${LEVEL_SECRET} THEN NULL ELSE body_text END, updated_at = ? WHERE ${whereSql}`,
        'rule_bulk_raise',
      ).run(nextTier, nextSrc, nextTier, now, ...whereParams);
      return { rule, affected_item_count: res.changes };
    }
    return { rule, affected_item_count: recomputeMatching(db, input.target_kind, input.target_id, now, onPurge) };
  })();
}

export function applyDeleteOwnerRule(
  db: SqliteDatabase,
  ruleId: string,
  onPurge?: (ids: readonly string[]) => void,
): { readonly deleted: boolean; readonly affected_item_count: number } {
  const now = Date.now();
  return db.transaction(() => {
    const rule = db.prepare('SELECT * FROM owner_rules WHERE id = ?', 'rule_get_del').get<OwnerRule>(ruleId);
    if (!rule) return { deleted: false, affected_item_count: 0 };
    db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rule_del').run(ruleId);
    return { deleted: true, affected_item_count: rule.rule_kind === 'tier' ? recomputeMatching(db, rule.target_kind, rule.target_id, now, onPurge) : 0 };
  })();
}
