// Atomic owner-rule mutations and bulk item recomputation (Plan 3.2, R8, R40, M0-11, A5).
// Uses resolveEffectiveTierWithLookup so bulk raises match single-item writes identically.

import { randomUUID } from 'node:crypto';
import type { UpsertOwnerRuleInput } from '../contracts/store.ts';
import {
  LEVEL_SECRET,
  type Level,
  type OwnerRule,
  type OwnerRuleTargetKind,
  type TierSource,
} from '../types.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import { placeholders } from './filters.ts';
import { checkpointAfterSecretPurge, purgeDerivedForItems } from './purge.ts';
import {
  loadRuleLookup,
  resolveEffectiveTierForItem,
  resolveEffectiveTierWithLookup,
  resolveOwnRuleTier,
  resolveParentItemRuleTier,
} from './rule-resolver.ts';
import { createVectorOps, type VectorOps } from './vectors.ts';

export {
  checkpointAfterSecretPurge,
  purgeDerivedForItems,
  resolveEffectiveTierForItem,
  resolveOwnRuleTier,
  resolveParentItemRuleTier,
};

export interface RuleMutationOutcome<T> {
  readonly result: T;
  readonly vectorOps: VectorOps;
  readonly purgedSecret: boolean;
}

interface CandidateItemRow {
  readonly id: string;
  readonly account_id: string;
  readonly source: string;
  readonly parent_item_id: string | null;
  readonly conversation_id: string | null;
  readonly sender_identity_id: string | null;
  readonly sender_person_id: string | null;
  readonly body_hash: string | null;
  readonly tier: number;
  readonly tier_source: TierSource;
}

const FOLDER_KINDS = "('folder','label','tag','notebook')";

function activeSubtreeSql(table: 'folders' | 'conversations'): string {
  const pCol = table === 'folders' ? 'parent_folder_id' : 'parent_conversation_id';
  const kPred =
    table === 'folders' ? `r.target_kind IN ${FOLDER_KINDS}` : "r.target_kind = 'conversation'";
  return (
    `WITH RECURSIVE active_sub(id) AS (SELECT ? UNION ALL ` +
    `SELECT t.id FROM ${table} t JOIN active_sub s ON t.${pCol} = s.id ` +
    `WHERE NOT EXISTS (SELECT 1 FROM owner_rules r WHERE r.rule_kind = 'tier' ` +
    `AND r.tier IS NOT NULL AND ${kPred} AND r.target_id = t.id)) SELECT id FROM active_sub`
  );
}

function targetSelector(
  kind: OwnerRuleTargetKind,
  id: string,
): { readonly sql: string; readonly params: SqlParam[] } {
  if (kind === 'item') {
    return {
      sql:
        'items.id IN (WITH RECURSIVE ch(id) AS (SELECT ? UNION ALL ' +
        'SELECT i.id FROM items i JOIN ch ON i.parent_item_id = ch.id) SELECT id FROM ch)',
      params: [id],
    };
  }
  if (kind === 'account') return { sql: 'items.account_id = ?', params: [id] };
  if (kind === 'source') return { sql: 'items.source = ?', params: [id] };
  if (kind === 'conversation') {
    return { sql: `items.conversation_id IN (${activeSubtreeSql('conversations')})`, params: [id] };
  }
  if (kind === 'person') {
    return {
      sql:
        '(EXISTS (SELECT 1 FROM item_people ip WHERE ip.item_id = items.id AND ip.person_id = ?) ' +
        'OR EXISTS (SELECT 1 FROM identities idn ' +
        'WHERE idn.id = items.sender_identity_id AND idn.person_id = ?))',
      params: [id, id],
    };
  }
  return {
    sql:
      'EXISTS (SELECT 1 FROM item_folders ifd ' +
      `WHERE ifd.item_id = items.id AND ifd.folder_id IN (${activeSubtreeSql('folders')}))`,
    params: [id],
  };
}

function loadLinkMap(
  db: SqliteDatabase,
  table: 'item_folders' | 'item_people',
  col: 'folder_id' | 'person_id',
  baseWhere: string,
  params: readonly SqlParam[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const rows = db
    .prepare(
      `SELECT l.item_id, l.${col} AS target_id FROM ${table} l ` +
        `JOIN items ON items.id = l.item_id WHERE ${baseWhere}`,
      `rule_rec_${table}`,
    )
    .all<{ item_id: string; target_id: string }>(...params);
  for (const r of rows) {
    const list = out.get(r.item_id);
    if (list) list.push(r.target_id);
    else out.set(r.item_id, [r.target_id]);
  }
  return out;
}

function recomputeByWhere(
  db: SqliteDatabase,
  whereSql: string,
  whereParams: readonly SqlParam[],
  now: number,
  vectorOps: VectorOps,
): { readonly affected: number; readonly purgedSecret: boolean } {
  const lookup = loadRuleLookup(db);
  const baseWhere =
    `items.status = 'live' AND items.tier_source != 'secret_screen' AND (${whereSql})`;
  const rows = db
    .prepare(
      `SELECT items.id, items.account_id, items.source, items.parent_item_id,
              items.conversation_id, items.sender_identity_id, idn.person_id AS sender_person_id,
              items.body_hash, items.tier, items.tier_source
       FROM items LEFT JOIN identities idn ON idn.id = items.sender_identity_id
       WHERE ${baseWhere}`,
      'rule_rec_rows',
    )
    .all<CandidateItemRow>(...whereParams);
  if (rows.length === 0) return { affected: 0, purgedSecret: false };

  const foldersByItem =
    lookup.rules.folder.size > 0
      ? loadLinkMap(db, 'item_folders', 'folder_id', baseWhere, whereParams)
      : null;
  const peopleByItem =
    lookup.rules.person.size > 0
      ? loadLinkMap(db, 'item_people', 'person_id', baseWhere, whereParams)
      : null;

  const upd = db.prepare(
    `UPDATE items SET tier = ?, tier_source = ?,
       body_text = CASE WHEN ? = ${LEVEL_SECRET} THEN NULL ELSE body_text END,
       tier_model = ?, judge_version = ?, judged_hash = ?, judged_at = ?, updated_at = ?
     WHERE id = ?`,
    'rule_rec_upd',
  );
  let affected = 0;
  const secretIds: string[] = [];
  for (const r of rows) {
    const next = resolveEffectiveTierWithLookup(db, lookup, {
      itemId: r.id,
      accountId: r.account_id,
      source: r.source,
      parentItemId: r.parent_item_id,
      conversationId: r.conversation_id,
      senderIdentityId: r.sender_identity_id,
      senderPersonId: r.sender_person_id,
      bodyHash: r.body_hash,
      folderIds: foldersByItem?.get(r.id) ?? [],
      personIds: peopleByItem?.get(r.id) ?? [],
    });
    if (r.tier !== next.tier || r.tier_source !== next.tierSource) {
      upd.run(
        next.tier, next.tierSource, next.tier,
        next.tierModel, next.judgeVersion, next.judgedHash, next.judgedAt, now, r.id,
      );
      if (next.tier === LEVEL_SECRET) secretIds.push(r.id);
      affected += 1;
    }
  }
  if (secretIds.length > 0) purgeDerivedForItems(db, secretIds, vectorOps);
  return { affected, purgedSecret: secretIds.length > 0 };
}

export function recomputeItems(
  db: SqliteDatabase,
  itemIds: readonly string[],
  now: number,
  vectorOps: VectorOps,
): { readonly affected: number; readonly purgedSecret: boolean } {
  if (!itemIds.length) return { affected: 0, purgedSecret: false };
  return recomputeByWhere(
    db, `items.id IN (${placeholders(itemIds.length)})`, [...itemIds], now, vectorOps,
  );
}

export function applyUpsertOwnerRule(
  db: SqliteDatabase,
  input: UpsertOwnerRuleInput,
): RuleMutationOutcome<{ readonly rule: OwnerRule; readonly affected_item_count: number }> {
  const now = Date.now();
  const vectorOps = createVectorOps();
  return db.transaction(() => {
    const nextTier: Level | null = input.tier ?? null;
    const rule = db
      .prepare(
        `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json,
           source_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET
           tier = excluded.tier, value_json = excluded.value_json,
           source_origin = excluded.source_origin, updated_at = excluded.updated_at
         RETURNING *`,
        'rule_upsert',
      )
      .get<OwnerRule>(
        input.id ?? randomUUID(), input.target_kind, input.target_id, input.rule_kind,
        nextTier, input.value_json ?? '{}', input.source_origin, now, now,
      )!;
    if (input.rule_kind !== 'tier' || nextTier === null) {
      return { result: { rule, affected_item_count: 0 }, vectorOps, purgedSecret: false };
    }
    const sel = targetSelector(input.target_kind, input.target_id);
    const rec = recomputeByWhere(db, sel.sql, sel.params, now, vectorOps);
    return {
      result: { rule, affected_item_count: rec.affected },
      vectorOps,
      purgedSecret: rec.purgedSecret,
    };
  })();
}

export function applyDeleteOwnerRule(
  db: SqliteDatabase,
  ruleId: string,
): RuleMutationOutcome<{ readonly deleted: boolean; readonly affected_item_count: number }> {
  const now = Date.now();
  const vectorOps = createVectorOps();
  return db.transaction(() => {
    const rule = db
      .prepare('SELECT * FROM owner_rules WHERE id = ?', 'rule_get_del')
      .get<OwnerRule>(ruleId);
    if (!rule) {
      return { result: { deleted: false, affected_item_count: 0 }, vectorOps, purgedSecret: false };
    }
    db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rule_del').run(ruleId);
    if (rule.rule_kind !== 'tier') {
      return { result: { deleted: true, affected_item_count: 0 }, vectorOps, purgedSecret: false };
    }
    const sel = targetSelector(rule.target_kind, rule.target_id);
    const rec = recomputeByWhere(db, sel.sql, sel.params, now, vectorOps);
    return {
      result: { deleted: true, affected_item_count: rec.affected },
      vectorOps,
      purgedSecret: rec.purgedSecret,
    };
  })();
}
