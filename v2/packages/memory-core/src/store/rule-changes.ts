// Atomic owner-rule change evaluation and application (L0 Amendment 24, part C).
// `checkOwnerRuleChange` performs pure reads only; `applyOwnerRuleChangeTx` runs the exact
// same check and (when permitted) the mutation + item recomputation + changes row in one
// `BEGIN IMMEDIATE` transaction, writing zero bytes when returning `needs_tap` or `not_found`.

import { randomUUID } from 'node:crypto';
import type {
  ApplyOwnerRuleChangeResult,
  OwnerRuleChange,
  OwnerRuleChangeCheck,
  UpsertOwnerRuleInput,
} from '../contracts/store.ts';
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
import {
  buildRuleLookup,
  resolveEffectiveTierWithLookup,
  type TierRuleRow,
} from './rule-resolver.ts';
import {
  loadLinkMap,
  parseRuleSnapshot,
  recomputeByWhere,
  recordRuleChangeRow,
  targetSelector,
  type CandidateItemRow,
  type RuleMutationOutcome,
} from './rules.ts';
import { createVectorOps } from './vectors.ts';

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

type TierMutation =
  | { readonly op: 'none' }
  | { readonly op: 'delete'; readonly ruleId: string }
  | {
      readonly op: 'set';
      readonly targetKind: OwnerRuleTargetKind;
      readonly targetId: string;
      readonly tier: Level | null;
    };

interface PlannedChangeBase {
  readonly found: true;
  readonly targetKind: OwnerRuleTargetKind;
  readonly targetId: string;
  readonly ruleKind: OwnerRuleKind;
  readonly beforeTier: Level | null;
  readonly afterTier: Level | null;
  readonly mutation: TierMutation;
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
      mutation:
        change.rule.rule_kind === 'tier'
          ? {
              op: 'set',
              targetKind: change.rule.target_kind,
              targetId: change.rule.target_id,
              tier: afterTier,
            }
          : { op: 'none' },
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
      mutation:
        existing.rule_kind === 'tier' ? { op: 'delete', ruleId: existing.id } : { op: 'none' },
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
  const mutation: TierMutation =
    targetRule.rule_kind !== 'tier'
      ? { op: 'none' }
      : origBefore === null
        ? { op: 'delete', ruleId: removeId }
        : {
            op: 'set',
            targetKind: origBefore.target_kind,
            targetId: origBefore.target_id,
            tier: tierOf(origBefore),
          };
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
    afterTier: tierOf(afterRule),
    mutation,
  };
}

function wouldAnyItemLower(
  db: SqliteDatabase,
  targetKind: OwnerRuleTargetKind,
  targetId: string,
  mutation: TierMutation,
): boolean {
  if (mutation.op === 'none') return false;
  const sel = targetSelector(targetKind, targetId);
  const baseWhere =
    `items.status = 'live' AND items.tier != ${LEVEL_SECRET} ` +
    `AND items.tier_source != 'secret_screen' AND (${sel.sql})`;
  const rows = db
    .prepare(
      `SELECT items.id, items.account_id, items.source, items.parent_item_id,
              items.conversation_id, items.sender_identity_id, idn.person_id AS sender_person_id,
              items.body_hash, items.tier, items.tier_source
       FROM items LEFT JOIN identities idn ON idn.id = items.sender_identity_id
       WHERE ${baseWhere}`,
      'rc_sim_rows',
    )
    .all<CandidateItemRow>(...sel.params);
  if (rows.length === 0) return false;

  const activeRows = db
    .prepare(
      'SELECT id, target_kind, target_id, tier FROM owner_rules ' +
        "WHERE rule_kind = 'tier' AND tier IS NOT NULL",
      'rc_sim_rules',
    )
    .all<TierRuleRow>();
  let simulated: TierRuleRow[];
  if (mutation.op === 'delete') {
    simulated = activeRows.filter((r) => r.id !== mutation.ruleId);
  } else {
    simulated = activeRows.filter(
      (r) => !(r.target_kind === mutation.targetKind && r.target_id === mutation.targetId),
    );
    if (mutation.tier !== null) {
      simulated.push({
        target_kind: mutation.targetKind,
        target_id: mutation.targetId,
        tier: mutation.tier,
      });
    }
  }
  const afterLookup = buildRuleLookup(simulated);
  const foldersByItem =
    afterLookup.rules.folder.size > 0
      ? loadLinkMap(db, 'item_folders', 'folder_id', baseWhere, sel.params)
      : null;
  const peopleByItem =
    afterLookup.rules.person.size > 0
      ? loadLinkMap(db, 'item_people', 'person_id', baseWhere, sel.params)
      : null;

  for (const r of rows) {
    const next = resolveEffectiveTierWithLookup(db, afterLookup, {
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
    if (next.tier < r.tier) return true;
  }
  return false;
}

function wouldPlanLower(db: SqliteDatabase, plan: PlannedChangeBase): boolean {
  if (ruleRank(plan.afterTier) < ruleRank(plan.beforeTier)) return true;
  if (plan.ruleKind !== 'tier') return false;
  return wouldAnyItemLower(db, plan.targetKind, plan.targetId, plan.mutation);
}

export function evaluateOwnerRuleChange(
  db: SqliteDatabase,
  change: OwnerRuleChange,
): OwnerRuleChangeCheck {
  const plan = planOwnerRuleChange(db, change);
  if (!plan.found) return { found: false, lowers: false };
  return { found: true, lowers: wouldPlanLower(db, plan) };
}

export function applyOwnerRuleChangeTx(
  db: SqliteDatabase,
  change: OwnerRuleChange,
  opts: ApplyOwnerRuleChangeOpts,
): RuleMutationOutcome<ApplyOwnerRuleChangeResult> {
  if (change.kind === 'set_rule') validateUpsertRuleInput(change.rule);
  const vectorOps = createVectorOps();
  return db.transaction<RuleMutationOutcome<ApplyOwnerRuleChangeResult>>(() => {
    const plan = planOwnerRuleChange(db, change);
    if (!plan.found) return { result: { status: 'not_found' }, vectorOps };
    if (wouldPlanLower(db, plan) && opts.tap !== 'given') {
      return { result: { status: 'needs_tap' }, vectorOps };
    }

    const changeSpec = { actor: opts.actor, op: opts.op };
    if (plan.kind === 'set_rule') {
      const nextTier: Level | null = plan.input.tier ?? null;
      const rule = db
        .prepare(
          `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json,
             source_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET
             tier = excluded.tier, value_json = excluded.value_json,
             source_origin = excluded.source_origin, updated_at = excluded.updated_at
           RETURNING *`,
          'rc_upsert',
        )
        .get<OwnerRule>(
          plan.input.id ?? randomUUID(),
          plan.input.target_kind,
          plan.input.target_id,
          plan.input.rule_kind,
          nextTier,
          plan.input.value_json ?? '{}',
          plan.input.source_origin,
          opts.nowMs,
          opts.nowMs,
        )!;
      let affected = 0;
      if (plan.ruleKind === 'tier' && (nextTier !== null || plan.beforeTier !== null)) {
        const sel = targetSelector(plan.targetKind, plan.targetId);
        affected = recomputeByWhere(db, sel.sql, sel.params, opts.nowMs, vectorOps);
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
        result: {
          status: 'applied',
          rule,
          affected_item_count: affected,
          change_id: changeId,
        },
        vectorOps,
      };
    }

    if (plan.kind === 'delete_rule') {
      db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rc_del').run(plan.existing.id);
      let affected = 0;
      if (plan.ruleKind === 'tier') {
        const sel = targetSelector(plan.targetKind, plan.targetId);
        affected = recomputeByWhere(db, sel.sql, sel.params, opts.nowMs, vectorOps);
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
        result: {
          status: 'applied',
          rule: null,
          affected_item_count: affected,
          change_id: changeId,
        },
        vectorOps,
      };
    }

    let restoredRule: OwnerRule | null;
    if (plan.origBefore === null) {
      db.prepare('DELETE FROM owner_rules WHERE id = ?', 'rc_undo_del').run(plan.removeId);
      restoredRule = findRuleByTarget(db, plan.targetKind, plan.targetId, plan.ruleKind);
    } else {
      restoredRule = db
        .prepare(
          `INSERT INTO owner_rules(id, target_kind, target_id, rule_kind, tier, value_json,
             source_origin, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(target_kind, target_id, rule_kind) DO UPDATE SET
             id = excluded.id, tier = excluded.tier, value_json = excluded.value_json,
             source_origin = excluded.source_origin, updated_at = excluded.updated_at
           RETURNING *`,
          'rc_undo_restore',
        )
        .get<OwnerRule>(
          plan.origBefore.id,
          plan.origBefore.target_kind,
          plan.origBefore.target_id,
          plan.origBefore.rule_kind,
          plan.origBefore.tier,
          plan.origBefore.value_json,
          plan.origBefore.source_origin,
          plan.origBefore.created_at,
          opts.nowMs,
        )!;
    }

    let affected = 0;
    if (plan.ruleKind === 'tier') {
      const sel = targetSelector(plan.targetKind, plan.targetId);
      affected = recomputeByWhere(db, sel.sql, sel.params, opts.nowMs, vectorOps);
    }
    db.prepare(
      'UPDATE changes SET undone_at = ? WHERE id = ? AND undone_at IS NULL',
      'rc_undo_mk',
    ).run(opts.nowMs, plan.changeRow.id);

    return {
      result: {
        status: 'applied',
        rule: restoredRule,
        affected_item_count: affected,
        change_id: plan.changeRow.id,
      },
      vectorOps,
    };
  })();
}
