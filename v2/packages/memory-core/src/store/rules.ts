// Atomic owner-rule mutations, undo ledger writes, and bulk item recomputation
// (Plan 3.2, R8, R40, M0-11, Amendments 5 & 9).

import { randomUUID } from 'node:crypto';
import type { UpsertOwnerRuleInput } from '../contracts/store.ts';
import {
  LEVEL_SECRET,
  type Change,
  type ChangeActor,
  type Level,
  type OwnerRule,
  type OwnerRuleTargetKind,
  type TierSource,
} from '../types.ts';
import { purgeDerivedForItems } from './chunks.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import { placeholders } from './filters.ts';
import { hasOriginalsTable } from './helpers.ts';
import {
  loadRuleLookup,
  resolveEffectiveTierForItem,
  resolveEffectiveTierWithLookup,
  resolveOwnRuleTier,
  resolveParentItemRuleTier,
} from './rule-resolver.ts';
import { createVectorOps, type VectorOps } from './vectors.ts';

export {
  purgeDerivedForItems,
  resolveEffectiveTierForItem,
  resolveOwnRuleTier,
  resolveParentItemRuleTier,
};

export interface RuleMutationOutcome<T> {
  readonly result: T;
  readonly vectorOps: VectorOps;
}

export interface RuleChangeSpec {
  readonly actor: ChangeActor;
  readonly op: string;
}

export interface CandidateItemRow {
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

/**
 * Single recursive subtree query answering "which items depend on this item"
 * (Fix 1: whole subtree in parent-before-child depth order, whatever each child follows).
 */
export const ITEM_SUBTREE_CTE =
  'WITH RECURSIVE item_sub(id, parent_item_id, depth) AS (' +
  'SELECT id, parent_item_id, 0 FROM items WHERE id = ? ' +
  'UNION ALL ' +
  'SELECT i.id, i.parent_item_id, item_sub.depth + 1 ' +
  'FROM items i JOIN item_sub ON i.parent_item_id = item_sub.id)';

export interface SubtreeDescendantRow {
  readonly id: string;
  readonly parent_item_id: string;
  readonly depth: number;
  readonly conversation_id: string | null;
  readonly status: string;
  readonly follows_conv: number;
  readonly follows_folders: number;
}

export function queryItemDescendants(db: SqliteDatabase, rootId: string): SubtreeDescendantRow[] {
  return db
    .prepare(
      `${ITEM_SUBTREE_CTE}
       SELECT s.id, s.parent_item_id, s.depth,
              i.conversation_id, i.status,
              COALESCE(ci.follows_conv, 0) AS follows_conv,
              COALESCE(ci.follows_folders, 0) AS follows_folders
       FROM item_sub s
       JOIN items i ON i.id = s.id
       LEFT JOIN child_inheritance ci ON ci.item_id = s.id
       WHERE s.depth > 0
       ORDER BY s.depth ASC`,
      'rule_sub_desc',
    )
    .all<SubtreeDescendantRow>(rootId);
}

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

export function targetSelector(
  kind: OwnerRuleTargetKind,
  id: string,
): { readonly sql: string; readonly params: SqlParam[] } {
  if (kind === 'item') {
    return {
      sql: `items.id IN (${ITEM_SUBTREE_CTE} SELECT id FROM item_sub)`,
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

export function loadLinkMap(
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

export function recomputeByWhere(
  db: SqliteDatabase,
  whereSql: string,
  whereParams: readonly SqlParam[],
  now: number,
  vectorOps: VectorOps,
): number {
  const lookup = loadRuleLookup(db);
  const baseWhere = `items.status = 'live' AND items.tier != ${LEVEL_SECRET} AND items.tier_source != 'secret_screen' AND (${whereSql})`;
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
  if (rows.length === 0) return 0;

  const foldersByItem =
    lookup.rules.folder.size > 0
      ? loadLinkMap(db, 'item_folders', 'folder_id', baseWhere, whereParams)
      : null;
  const peopleByItem =
    lookup.rules.person.size > 0
      ? loadLinkMap(db, 'item_people', 'person_id', baseWhere, whereParams)
      : null;

  const origCol = hasOriginalsTable(db)
    ? `, original = CASE WHEN ? = ${LEVEL_SECRET} THEN NULL ELSE original END`
    : '';
  const upd = db.prepare(
    `UPDATE items SET tier = ?, tier_source = ?,
       body_text = CASE WHEN ? = ${LEVEL_SECRET} THEN NULL ELSE body_text END,
       title = CASE WHEN ? = ${LEVEL_SECRET} THEN NULL ELSE title END,
       metadata_json = CASE WHEN ? = ${LEVEL_SECRET} THEN '{}' ELSE metadata_json END,
       tier_model = ?, judge_version = ?, judged_hash = ?, judged_at = ?, updated_at = ?${origCol}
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
      const args: SqlParam[] = [
        next.tier,
        next.tierSource,
        next.tier,
        next.tier,
        next.tier,
        next.tierModel,
        next.judgeVersion,
        next.judgedHash,
        next.judgedAt,
        now,
      ];
      if (origCol) args.push(next.tier);
      args.push(r.id);
      upd.run(...args);
      if (next.tier === LEVEL_SECRET) secretIds.push(r.id);
      affected += 1;
    }
  }
  if (secretIds.length > 0) purgeDerivedForItems(db, secretIds, vectorOps);
  return affected;
}

export function recordRuleChangeRow(
  db: SqliteDatabase,
  change: RuleChangeSpec,
  targetId: string,
  beforeRule: OwnerRule | null,
  afterRule: OwnerRule | null,
  now: number,
): string {
  const changeId = randomUUID();
  db.prepare(
    `INSERT INTO changes(id, actor, op, target_kind, target_id, before_json, after_json, created_at)
     VALUES (?, ?, ?, 'owner_rule', ?, ?, ?, ?)`,
    'rule_ins_change',
  ).run(
    changeId,
    change.actor,
    change.op,
    targetId,
    JSON.stringify(beforeRule),
    JSON.stringify(afterRule),
    now,
  );
  return changeId;
}

export function recomputeItems(
  db: SqliteDatabase,
  itemIds: readonly string[],
  now: number,
  vectorOps: VectorOps,
): number {
  if (!itemIds.length) return 0;
  return recomputeByWhere(
    db,
    `items.id IN (${placeholders(itemIds.length)})`,
    [...itemIds],
    now,
    vectorOps,
  );
}

export function recomputeConversationSubtree(
  db: SqliteDatabase,
  conversationId: string,
  now: number,
  vectorOps: VectorOps,
): number {
  const sel = targetSelector('conversation', conversationId);
  return recomputeByWhere(db, sel.sql, sel.params, now, vectorOps);
}

export function applyUpsertOwnerRule(
  db: SqliteDatabase,
  input: UpsertOwnerRuleInput,
): RuleMutationOutcome<{
  readonly rule: OwnerRule;
  readonly affected_item_count: number;
  readonly change_id?: string;
}> {
  const now = Date.now();
  const vectorOps = createVectorOps();
  return db.transaction(() => {
    const prevRule =
      db
        .prepare(
          'SELECT * FROM owner_rules WHERE target_kind = ? AND target_id = ? AND rule_kind = ?',
          'rule_get_prev',
        )
        .get<OwnerRule>(input.target_kind, input.target_id, input.rule_kind) ?? null;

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
        input.id ?? randomUUID(),
        input.target_kind,
        input.target_id,
        input.rule_kind,
        nextTier,
        input.value_json ?? '{}',
        input.source_origin,
        now,
        now,
      )!;

    let affected = 0;
    if (input.rule_kind === 'tier' && nextTier !== null) {
      const sel = targetSelector(input.target_kind, input.target_id);
      affected = recomputeByWhere(db, sel.sql, sel.params, now, vectorOps);
    }

    const changeId = input.change
      ? recordRuleChangeRow(db, input.change, rule.id, prevRule, rule, now)
      : undefined;

    return {
      result: {
        rule,
        affected_item_count: affected,
        ...(changeId !== undefined ? { change_id: changeId } : {}),
      },
      vectorOps,
    };
  })();
}

export function applyDeleteOwnerRule(
  db: SqliteDatabase,
  ruleId: string,
  change?: RuleChangeSpec,
): RuleMutationOutcome<{
  readonly deleted: boolean;
  readonly affected_item_count: number;
  readonly change_id?: string;
}> {
  const now = Date.now();
  const vectorOps = createVectorOps();
  return db.transaction(() => {
    const rule = db
      .prepare('SELECT * FROM owner_rules WHERE id = ?', 'rule_get_del')
      .get<OwnerRule>(ruleId);
    if (!rule) {
      return {
        result: { deleted: false, affected_item_count: 0 },
        vectorOps,
      };
    }

    db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rule_del').run(ruleId);
    let affected = 0;
    if (rule.rule_kind === 'tier') {
      const sel = targetSelector(rule.target_kind, rule.target_id);
      affected = recomputeByWhere(db, sel.sql, sel.params, now, vectorOps);
    }

    const changeId = change ? recordRuleChangeRow(db, change, rule.id, rule, null, now) : undefined;

    return {
      result: {
        deleted: true,
        affected_item_count: affected,
        ...(changeId !== undefined ? { change_id: changeId } : {}),
      },
      vectorOps,
    };
  })();
}

export function parseRuleSnapshot(raw: string): OwnerRule | null {
  const parsed = JSON.parse(raw) as unknown;
  if (parsed === null) return null;
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid owner_rule snapshot in changes row');
  }
  return parsed as OwnerRule;
}

export function applyUndoOwnerRuleChange(
  db: SqliteDatabase,
  changeId: string,
  nowMs: number,
): RuleMutationOutcome<{ readonly undone: boolean; readonly affected_item_count: number }> {
  const vectorOps = createVectorOps();
  return db.transaction(() => {
    const row = db
      .prepare('SELECT * FROM changes WHERE id = ?', 'rule_undo_get')
      .get<Change>(changeId);
    if (!row || row.undone_at !== null || row.target_kind !== 'owner_rule') {
      return { result: { undone: false, affected_item_count: 0 }, vectorOps };
    }

    const beforeRule = parseRuleSnapshot(row.before_json);
    const afterRule = parseRuleSnapshot(row.after_json);
    if (beforeRule === null) {
      const removeId = afterRule?.id ?? row.target_id;
      db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rule_undo_del').run(removeId);
    } else {
      db.prepare(
        `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json,
           source_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET
           id = excluded.id, tier = excluded.tier, value_json = excluded.value_json,
           source_origin = excluded.source_origin, updated_at = excluded.updated_at`,
        'rule_undo_restore',
      ).run(
        beforeRule.id,
        beforeRule.target_kind,
        beforeRule.target_id,
        beforeRule.rule_kind,
        beforeRule.tier,
        beforeRule.value_json,
        beforeRule.source_origin,
        beforeRule.created_at,
        nowMs,
      );
    }

    let affected = 0;
    const targetRule = beforeRule ?? afterRule;
    if (targetRule && targetRule.rule_kind === 'tier') {
      const sel = targetSelector(targetRule.target_kind, targetRule.target_id);
      affected = recomputeByWhere(db, sel.sql, sel.params, nowMs, vectorOps);
    }

    db.prepare(
      'UPDATE changes SET undone_at = ? WHERE id = ? AND undone_at IS NULL',
      'rule_undo_mk',
    ).run(nowMs, changeId);

    return {
      result: { undone: true, affected_item_count: affected },
      vectorOps,
    };
  })();
}
