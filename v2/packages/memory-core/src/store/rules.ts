// Atomic owner-rule mutations, undo ledger writes, and bulk item recomputation
// (Plan 3.2, R8, R40, M0-11, Amendments 5 & 9, rulings-1213 §5).

import { randomUUID } from 'node:crypto';
import type { UpsertOwnerRuleInput } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_SECRET,
  type Change,
  type ChangeActor,
  type Level,
  type OwnerRule,
  type OwnerRuleTargetKind,
} from '../types.ts';
import { makeItemSecret } from './chunks.ts';
import type { SqliteDatabase, SqlParam } from './driver.ts';
import { walkResolvedCandidates } from './rule-resolver.ts';

export interface RuleChangeSpec {
  readonly actor: ChangeActor;
  readonly op: string;
}

const FOLDER_KINDS = "('folder','label','tag','notebook')";

/** Cycle-safe recursive subtree query answering "which items descend from this item". */
export const ITEM_SUBTREE_CTE =
  'WITH RECURSIVE item_sub(id) AS (' +
  'SELECT id FROM items WHERE id = ? ' +
  'UNION ' +
  'SELECT i.id FROM items i JOIN item_sub s ON i.parent_item_id = s.id)';

function activeSubtreeSql(table: 'folders' | 'conversations'): string {
  const pCol = table === 'folders' ? 'parent_folder_id' : 'parent_conversation_id';
  const kPred =
    table === 'folders' ? `r.target_kind IN ${FOLDER_KINDS}` : "r.target_kind = 'conversation'";
  return (
    `WITH RECURSIVE active_sub(id) AS (SELECT ? UNION ` +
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

export function recomputeByWhere(
  db: SqliteDatabase,
  limits: Limits,
  whereSql: string,
  whereParams: readonly SqlParam[],
  now: number,
): number {
  const upd = db.prepare(
    `UPDATE items SET tier = ?, tier_source = ?,
       tier_model = ?, judge_version = ?, judged_hash = ?, judged_at = ?, updated_at = ?
     WHERE id = ?`,
    'rule_rec_upd',
  );
  let affected = 0;
  walkResolvedCandidates(db, limits, whereSql, whereParams, 'rule_rec_rows', (rows) => {
    for (const r of rows) {
      if (r.cur_tier === r.eff_tier && r.cur_tier_source === r.eff_source) continue;
      if (r.eff_tier === LEVEL_SECRET) {
        makeItemSecret(db, {
          itemId: r.id,
          tierSource: r.eff_source,
          title: null,
          metaJson: '{}',
          screenedHash: null,
          now,
        });
      } else {
        upd.run(
          r.eff_tier,
          r.eff_source,
          r.tier_model,
          r.judge_version,
          r.judged_hash,
          r.judged_at,
          now,
          r.id,
        );
      }
      affected += 1;
    }
  });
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

export function recomputeConversationSubtree(
  db: SqliteDatabase,
  limits: Limits,
  conversationId: string,
  now: number,
): number {
  const sel = targetSelector('conversation', conversationId);
  return recomputeByWhere(db, limits, sel.sql, sel.params, now);
}

export function upsertRuleRow(
  db: SqliteDatabase,
  input: UpsertOwnerRuleInput,
  now: number,
  stmtName: string,
): OwnerRule {
  return db
    .prepare(
      `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json,
         source_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET
         tier = excluded.tier, value_json = excluded.value_json,
         source_origin = excluded.source_origin, updated_at = excluded.updated_at
       RETURNING *`,
      stmtName,
    )
    .get<OwnerRule>(
      input.id ?? randomUUID(),
      input.target_kind,
      input.target_id,
      input.rule_kind,
      input.tier ?? null,
      input.value_json ?? '{}',
      input.source_origin,
      now,
      now,
    )!;
}

export function restoreRuleRow(
  db: SqliteDatabase,
  rule: OwnerRule,
  now: number,
  stmtName: string,
): OwnerRule {
  return db
    .prepare(
      `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json,
         source_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET
         id = excluded.id, tier = excluded.tier, value_json = excluded.value_json,
         source_origin = excluded.source_origin, updated_at = excluded.updated_at
       RETURNING *`,
      stmtName,
    )
    .get<OwnerRule>(
      rule.id,
      rule.target_kind,
      rule.target_id,
      rule.rule_kind,
      rule.tier,
      rule.value_json,
      rule.source_origin,
      rule.created_at,
      now,
    )!;
}

export function applyUpsertOwnerRule(
  db: SqliteDatabase,
  limits: Limits,
  input: UpsertOwnerRuleInput,
): {
  readonly rule: OwnerRule;
  readonly affected_item_count: number;
  readonly change_id?: string;
} {
  const now = Date.now();
  return db.transaction(() => {
    const prevRule =
      db
        .prepare(
          'SELECT * FROM owner_rules WHERE target_kind = ? AND target_id = ? AND rule_kind = ?',
          'rule_get_prev',
        )
        .get<OwnerRule>(input.target_kind, input.target_id, input.rule_kind) ?? null;

    const nextTier: Level | null = input.tier ?? null;
    const rule = upsertRuleRow(db, input, now, 'rule_upsert');

    let affected = 0;
    if (input.rule_kind === 'tier' && (nextTier !== null || prevRule?.tier != null)) {
      const sel = targetSelector(input.target_kind, input.target_id);
      affected = recomputeByWhere(db, limits, sel.sql, sel.params, now);
    }

    const changeId = input.change
      ? recordRuleChangeRow(db, input.change, rule.id, prevRule, rule, now)
      : undefined;

    return {
      rule,
      affected_item_count: affected,
      ...(changeId !== undefined ? { change_id: changeId } : {}),
    };
  })();
}

export function applyDeleteOwnerRule(
  db: SqliteDatabase,
  limits: Limits,
  ruleId: string,
  change?: RuleChangeSpec,
): {
  readonly deleted: boolean;
  readonly affected_item_count: number;
  readonly change_id?: string;
} {
  const now = Date.now();
  return db.transaction(() => {
    const rule = db
      .prepare('SELECT * FROM owner_rules WHERE id = ?', 'rule_get_del')
      .get<OwnerRule>(ruleId);
    if (!rule) {
      return { deleted: false, affected_item_count: 0 };
    }

    db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rule_del').run(ruleId);
    let affected = 0;
    if (rule.rule_kind === 'tier') {
      const sel = targetSelector(rule.target_kind, rule.target_id);
      affected = recomputeByWhere(db, limits, sel.sql, sel.params, now);
    }

    const changeId = change ? recordRuleChangeRow(db, change, rule.id, rule, null, now) : undefined;

    return {
      deleted: true,
      affected_item_count: affected,
      ...(changeId !== undefined ? { change_id: changeId } : {}),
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
  limits: Limits,
  changeId: string,
  nowMs: number,
): { readonly undone: boolean; readonly affected_item_count: number } {
  return db.transaction(() => {
    const row = db
      .prepare('SELECT * FROM changes WHERE id = ?', 'rule_undo_get')
      .get<Change>(changeId);
    if (!row || row.undone_at !== null || row.target_kind !== 'owner_rule') {
      return { undone: false, affected_item_count: 0 };
    }

    const beforeRule = parseRuleSnapshot(row.before_json);
    const afterRule = parseRuleSnapshot(row.after_json);
    if (beforeRule === null) {
      const removeId = afterRule?.id ?? row.target_id;
      db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rule_undo_del').run(removeId);
    } else {
      restoreRuleRow(db, beforeRule, nowMs, 'rule_undo_restore');
    }

    let affected = 0;
    const targetRule = beforeRule ?? afterRule;
    if (targetRule && targetRule.rule_kind === 'tier') {
      const sel = targetSelector(targetRule.target_kind, targetRule.target_id);
      affected = recomputeByWhere(db, limits, sel.sql, sel.params, nowMs);
    }

    db.prepare(
      'UPDATE changes SET undone_at = ? WHERE id = ? AND undone_at IS NULL',
      'rule_undo_mk',
    ).run(nowMs, changeId);

    return { undone: true, affected_item_count: affected };
  })();
}
