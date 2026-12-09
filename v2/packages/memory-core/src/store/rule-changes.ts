// Atomic owner-rule change evaluation and application (L0 Amendment 24, part C; rulings-1213 §5).
// `checkOwnerRuleChange` performs pure reads only; `applyOwnerRuleChangeTx` runs the exact
// same check and (when permitted) the mutation + item recomputation + changes row in one
// `BEGIN IMMEDIATE` transaction, writing zero bytes when returning `needs_tap` or `not_found`.

import type {
  ApplyOwnerRuleChangeResult,
  OwnerRuleChange,
  OwnerRuleChangeCheck,
  UpsertOwnerRuleInput,
} from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import {
  LEVEL_PRIVATE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  LEVEL_SECURE,
  isLevel,
  type Change,
  type ChangeActor,
  type Level,
  type OwnerRule,
  type OwnerRuleKind,
  type OwnerRuleTargetKind,
} from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { walkResolvedCandidates, type RuleOverride } from './rule-resolver.ts';
import {
  parseRuleSnapshot,
  recomputeByWhere,
  recordRuleChangeRow,
  restoreRuleRow,
  targetSelector,
  upsertRuleRow,
} from './rules.ts';

export interface ApplyOwnerRuleChangeOpts {
  readonly tap: 'given' | 'none';
  readonly actor: ChangeActor;
  readonly op: string;
  readonly nowMs: number;
}

const VALID_TARGET_KINDS = new Set<string>([
  'source',
  'account',
  'folder',
  'conversation',
  'label',
  'tag',
  'notebook',
  'person',
  'item',
]);
const VALID_RULE_KINDS = new Set<string>(['tier', 'person_about', 'person_correction']);
const VALID_ORIGINS = new Set<string>(['dashboard', 'agent', 'migrator']);

// Rank table: Private 0, no rule (null) 1, Secure 2, ReservedLocal 3, Secret 4.
const RANK_ORDER: readonly (Level | null)[] = [
  LEVEL_PRIVATE,
  null,
  LEVEL_SECURE,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
];

function ruleRank(tier: Level | null): number {
  return RANK_ORDER.indexOf(tier);
}

function tierOf(rule: OwnerRule | null): Level | null {
  if (!rule || rule.rule_kind !== 'tier' || rule.tier === null) return null;
  return Number(rule.tier) as Level;
}

function validateUpsertRuleInput(input: UpsertOwnerRuleInput): void {
  if (!VALID_TARGET_KINDS.has(input.target_kind)) {
    throw new Error(`Invalid owner rule target_kind: ${String(input.target_kind)}`);
  }
  if (!VALID_RULE_KINDS.has(input.rule_kind)) {
    throw new Error(`Invalid owner rule rule_kind: ${String(input.rule_kind)}`);
  }
  if (!VALID_ORIGINS.has(input.source_origin)) {
    throw new Error(`Invalid owner rule source_origin: ${String(input.source_origin)}`);
  }
  if (input.tier !== undefined && input.tier !== null && !isLevel(input.tier)) {
    throw new Error(`Invalid owner rule tier: ${String(input.tier)}`);
  }
}

interface PlannedChangeBase {
  readonly found: true;
  readonly targetKind: OwnerRuleTargetKind;
  readonly targetId: string;
  readonly ruleKind: OwnerRuleKind;
  readonly beforeTier: Level | null;
  readonly afterTier: Level | null;
  readonly override: RuleOverride | null;
}

type PlannedChange =
  | { readonly found: false }
  | (PlannedChangeBase & {
      readonly kind: 'set_rule';
      readonly input: UpsertOwnerRuleInput;
      readonly prevRule: OwnerRule | null;
    })
  | (PlannedChangeBase & {
      readonly kind: 'delete_rule';
      readonly existing: OwnerRule;
    })
  | (PlannedChangeBase & {
      readonly kind: 'undo';
      readonly changeRow: Change;
      readonly origBefore: OwnerRule | null;
      readonly origAfter: OwnerRule | null;
      readonly removeId: string;
    });

function findRuleByTarget(
  db: SqliteDatabase,
  targetKind: OwnerRuleTargetKind,
  targetId: string,
  ruleKind: OwnerRuleKind,
): OwnerRule | null {
  return (
    db
      .prepare(
        'SELECT * FROM owner_rules WHERE target_kind = ? AND target_id = ? AND rule_kind = ?',
        'rc_get_by_target',
      )
      .get<OwnerRule>(targetKind, targetId, ruleKind) ?? null
  );
}

function findUndoableRuleChange(db: SqliteDatabase, changeId?: string): Change | null {
  if (changeId !== undefined) {
    const row = db
      .prepare('SELECT * FROM changes WHERE id = ?', 'rc_undo_get')
      .get<Change>(changeId);
    if (!row || row.undone_at !== null || row.target_kind !== 'owner_rule') return null;
    return row;
  }
  return (
    db
      .prepare(
        "SELECT * FROM changes WHERE undone_at IS NULL AND target_kind = 'owner_rule' " +
          'ORDER BY created_at DESC, rowid DESC LIMIT 1',
        'rc_undo_latest',
      )
      .get<Change>() ?? null
  );
}

function planOwnerRuleChange(db: SqliteDatabase, change: OwnerRuleChange): PlannedChange {
  if (change.kind === 'set_rule') {
    validateUpsertRuleInput(change.rule);
    const prevRule = findRuleByTarget(
      db,
      change.rule.target_kind,
      change.rule.target_id,
      change.rule.rule_kind,
    );
    const afterTier: Level | null =
      change.rule.rule_kind === 'tier' ? (change.rule.tier ?? null) : null;
    return {
      found: true,
      kind: 'set_rule',
      input: change.rule,
      prevRule,
      targetKind: change.rule.target_kind,
      targetId: change.rule.target_id,
      ruleKind: change.rule.rule_kind,
      beforeTier: tierOf(prevRule),
      afterTier,
      override:
        change.rule.rule_kind === 'tier'
          ? {
              targetKind: change.rule.target_kind,
              targetId: change.rule.target_id,
              tier: afterTier,
            }
          : null,
    };
  }

  if (change.kind === 'delete_rule') {
    const existing = db
      .prepare('SELECT * FROM owner_rules WHERE id = ?', 'rc_get_del')
      .get<OwnerRule>(change.rule_id);
    if (!existing) return { found: false };
    return {
      found: true,
      kind: 'delete_rule',
      existing,
      targetKind: existing.target_kind,
      targetId: existing.target_id,
      ruleKind: existing.rule_kind,
      beforeTier: tierOf(existing),
      afterTier: null,
      override:
        existing.rule_kind === 'tier'
          ? { targetKind: existing.target_kind, targetId: existing.target_id, tier: null }
          : null,
    };
  }

  const changeRow = findUndoableRuleChange(db, change.change_id);
  if (!changeRow) return { found: false };
  const origBefore = parseRuleSnapshot(changeRow.before_json);
  const origAfter = parseRuleSnapshot(changeRow.after_json);
  const targetRule = origBefore ?? origAfter;
  if (!targetRule) return { found: false };
  const currentRule = findRuleByTarget(
    db,
    targetRule.target_kind,
    targetRule.target_id,
    targetRule.rule_kind,
  );
  const removeId = origAfter?.id ?? changeRow.target_id;
  const afterRule =
    origBefore === null
      ? currentRule !== null && currentRule.id === removeId
        ? null
        : currentRule
      : origBefore;
  const afterTier = tierOf(afterRule);
  return {
    found: true,
    kind: 'undo',
    changeRow,
    origBefore,
    origAfter,
    removeId,
    targetKind: targetRule.target_kind,
    targetId: targetRule.target_id,
    ruleKind: targetRule.rule_kind,
    beforeTier: tierOf(currentRule),
    afterTier,
    override:
      targetRule.rule_kind === 'tier'
        ? {
            targetKind: targetRule.target_kind,
            targetId: targetRule.target_id,
            tier: afterTier,
          }
        : null,
  };
}

function wouldPlanLower(db: SqliteDatabase, limits: Limits, plan: PlannedChangeBase): boolean {
  if (ruleRank(plan.afterTier) < ruleRank(plan.beforeTier)) return true;
  if (plan.ruleKind !== 'tier' || plan.override === null) return false;
  const sel = targetSelector(plan.targetKind, plan.targetId);
  let lowers = false;
  walkResolvedCandidates(
    db,
    limits,
    sel.sql,
    sel.params,
    'rc_sim_rows',
    (rows) => {
      for (const r of rows) {
        if (r.eff_tier < r.cur_tier) {
          lowers = true;
          return false;
        }
      }
    },
    plan.override,
  );
  return lowers;
}

export function evaluateOwnerRuleChange(
  db: SqliteDatabase,
  limits: Limits,
  change: OwnerRuleChange,
): OwnerRuleChangeCheck {
  const plan = planOwnerRuleChange(db, change);
  if (!plan.found) return { found: false, lowers: false };
  return { found: true, lowers: wouldPlanLower(db, limits, plan) };
}

export function applyOwnerRuleChangeTx(
  db: SqliteDatabase,
  limits: Limits,
  change: OwnerRuleChange,
  opts: ApplyOwnerRuleChangeOpts,
): ApplyOwnerRuleChangeResult {
  if (change.kind === 'set_rule') validateUpsertRuleInput(change.rule);
  return db.transaction<ApplyOwnerRuleChangeResult>(() => {
    const plan = planOwnerRuleChange(db, change);
    if (!plan.found) return { status: 'not_found' };
    if (wouldPlanLower(db, limits, plan) && opts.tap !== 'given') {
      return { status: 'needs_tap' };
    }

    const changeSpec = { actor: opts.actor, op: opts.op };
    if (plan.kind === 'set_rule') {
      const nextTier: Level | null = plan.input.tier ?? null;
      const rule = upsertRuleRow(db, plan.input, opts.nowMs, 'rc_upsert');
      let affected = 0;
      if (plan.ruleKind === 'tier' && (nextTier !== null || plan.beforeTier !== null)) {
        const sel = targetSelector(plan.targetKind, plan.targetId);
        affected = recomputeByWhere(db, limits, sel.sql, sel.params, opts.nowMs);
      }
      const changeId = recordRuleChangeRow(
        db,
        changeSpec,
        rule.id,
        plan.prevRule,
        rule,
        opts.nowMs,
      );
      return {
        status: 'applied',
        rule,
        affected_item_count: affected,
        change_id: changeId,
      };
    }

    if (plan.kind === 'delete_rule') {
      db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rc_del').run(plan.existing.id);
      let affected = 0;
      if (plan.ruleKind === 'tier') {
        const sel = targetSelector(plan.targetKind, plan.targetId);
        affected = recomputeByWhere(db, limits, sel.sql, sel.params, opts.nowMs);
      }
      const changeId = recordRuleChangeRow(
        db,
        changeSpec,
        plan.existing.id,
        plan.existing,
        null,
        opts.nowMs,
      );
      return {
        status: 'applied',
        rule: null,
        affected_item_count: affected,
        change_id: changeId,
      };
    }

    let restoredRule: OwnerRule | null;
    if (plan.origBefore === null) {
      db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rc_undo_del').run(plan.removeId);
      restoredRule = findRuleByTarget(db, plan.targetKind, plan.targetId, plan.ruleKind);
    } else {
      restoredRule = restoreRuleRow(db, plan.origBefore, opts.nowMs, 'rc_undo_restore');
    }

    let affected = 0;
    if (plan.ruleKind === 'tier') {
      const sel = targetSelector(plan.targetKind, plan.targetId);
      affected = recomputeByWhere(db, limits, sel.sql, sel.params, opts.nowMs);
    }
    db.prepare(
      'UPDATE changes SET undone_at = ? WHERE id = ? AND undone_at IS NULL',
      'rc_undo_mk',
    ).run(opts.nowMs, plan.changeRow.id);

    return {
      status: 'applied',
      rule: restoredRule,
      affected_item_count: affected,
      change_id: plan.changeRow.id,
    };
  })();
}
