// OwnerRuleWriter and privacy/undo ManageExecutor with Wall 2 serialized check-and-write (A.5, A.7, A9).

import {
  isLevel,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type CallerContext,
  type ChangeActor,
  type Level,
  type OwnerRuleOrigin,
  type Store,
  type UpsertOwnerRuleInput,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type ManageExecution,
  type ManageExecutor,
  type OwnerRuleApplyResult,
  type OwnerRuleChange,
  type OwnerRuleWriter,
  type TapProof,
} from '../contracts.ts';
import type { ManageOperation } from '../engine/api-types.ts';
import { callerBindingKey, hashGateRequest, type ApprovalStore } from './approvals.ts';

function actorForCaller(caller: CallerContext): ChangeActor {
  if (caller.surface === 'dashboard') return 'owner_dashboard';
  return caller.surface === 'cli' ? 'owner_cli' : 'owner_agent';
}

function originForCaller(caller: CallerContext): OwnerRuleOrigin {
  return caller.surface === 'dashboard' ? 'dashboard' : 'agent';
}

function isOwnerTurnCaller(caller: CallerContext): boolean {
  return (
    caller.sender_is_owner &&
    (caller.session_kind === 'owner_dm' ||
      caller.session_kind === 'local_mcp' ||
      caller.session_kind === 'cli' ||
      caller.session_kind === 'dashboard')
  );
}

function extractRuleTier(json: string): { readonly known: boolean; readonly tier: Level | null } {
  try {
    const parsed = JSON.parse(json) as unknown;
    if (parsed === null || parsed === undefined) return { known: true, tier: null };
    if (typeof parsed !== 'object') return { known: false, tier: null };
    const obj = parsed as Record<string, unknown>;
    const ruleObj =
      obj['rule'] && typeof obj['rule'] === 'object'
        ? (obj['rule'] as Record<string, unknown>)
        : obj;
    if (ruleObj['rule_kind'] !== undefined && ruleObj['rule_kind'] !== 'tier') {
      return { known: true, tier: null };
    }
    const tier = ruleObj['tier'];
    if (tier === null || tier === undefined) return { known: true, tier: null };
    return isLevel(tier) ? { known: true, tier } : { known: false, tier: null };
  } catch {
    return { known: false, tier: null };
  }
}

function willUndoLower(beforeJson: string, afterJson: string): boolean {
  const before = extractRuleTier(beforeJson);
  const after = extractRuleTier(afterJson);
  if (!before.known || !after.known) return true;
  if (before.tier === LEVEL_PRIVATE && after.tier !== LEVEL_PRIVATE) return true;
  return (
    after.tier !== null &&
    after.tier > LEVEL_PRIVATE &&
    (before.tier === null || before.tier < after.tier)
  );
}

function isOwnerSelectableLevel(level: unknown): level is Level {
  return level === LEVEL_PRIVATE || level === LEVEL_SECURE || level === LEVEL_SECRET;
}

async function willSetRuleLower(store: Store, rule: UpsertOwnerRuleInput): Promise<boolean> {
  if (rule.rule_kind !== 'tier') return false;
  if (rule.tier === undefined || rule.tier === null || !isOwnerSelectableLevel(rule.tier)) {
    throw new EngineApiError(
      'bad_request',
      'Tier rule requires a valid privacy level (0, 10, 30).',
    );
  }
  if (rule.tier === LEVEL_PRIVATE) return true;
  const existing = await store.listOwnerRules({
    target_kind: rule.target_kind,
    target_id: rule.target_id,
    rule_kind: 'tier',
  });
  return existing.some((row) => row.tier !== null && row.tier > rule.tier!);
}

type RuleStepOutcome =
  | {
      readonly status: 'applied';
      readonly affected: number;
      readonly changeId?: string;
      readonly ruleId?: string;
      readonly summary: string;
    }
  | {
      readonly status: 'needs_tap';
      readonly summary: string;
      readonly metadata: Readonly<Record<string, unknown>>;
    }
  | { readonly status: 'no_tap_needed' }
  | { readonly status: 'not_found'; readonly summary: string };

export interface OwnerRuleEngine {
  readonly writer: OwnerRuleWriter;
  readonly executor: ManageExecutor;
}

export function createOwnerRuleEngine(params: {
  readonly store: Store;
  readonly approvals: ApprovalStore;
  readonly nowMs: () => number;
}): OwnerRuleEngine {
  const { store, approvals, nowMs } = params;

  // Wall 2: serialize every owner-rule check and write through one queue inside gate/.
  let ruleLock: Promise<unknown> = Promise.resolve();
  const withRuleLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = ruleLock.then(fn, fn);
    ruleLock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const runRuleChange = (
    change: OwnerRuleChange,
    actor: ChangeActor,
    tap: TapProof,
    opLabel: string,
  ): Promise<RuleStepOutcome> =>
    withRuleLock(async (): Promise<RuleStepOutcome> => {
      if (change.kind === 'set_rule') {
        const lowers = await willSetRuleLower(store, change.rule);
        if (lowers && tap !== 'given') {
          return {
            status: 'needs_tap',
            summary:
              change.summary ??
              `Lower privacy level of ${change.rule.target_kind} ${change.rule.target_id}`,
            metadata: {
              target_kind: change.rule.target_kind,
              target_id: change.rule.target_id,
              level: change.rule.tier,
            },
          };
        }
        if (tap === 'check') return { status: 'no_tap_needed' };
        const saved = await store.upsertOwnerRule({
          ...change.rule,
          change: change.rule.change ?? { actor, op: opLabel },
        });
        return {
          status: 'applied',
          affected: saved.affected_item_count,
          changeId: saved.change_id,
          ruleId: saved.rule.id,
          summary: `Updated privacy rule for ${change.rule.target_kind} ${change.rule.target_id}.`,
        };
      }

      if (change.kind === 'delete_rule') {
        const existing = (await store.listOwnerRules()).find((row) => row.id === change.rule_id);
        if (!existing) return { status: 'not_found', summary: `Rule ${change.rule_id} not found.` };
        const lowers =
          existing.rule_kind === 'tier' && existing.tier !== null && existing.tier > LEVEL_PRIVATE;
        if (lowers && tap !== 'given') {
          return {
            status: 'needs_tap',
            summary: change.summary ?? `Remove rule ${change.rule_id}`,
            metadata: { rule_id: change.rule_id },
          };
        }
        if (tap === 'check') return { status: 'no_tap_needed' };
        const deleted = await store.deleteOwnerRule(change.rule_id, { actor, op: opLabel });
        return {
          status: 'applied',
          affected: deleted.affected_item_count,
          changeId: deleted.change_id,
          summary: `Removed rule ${change.rule_id}.`,
        };
      }

      const target = change.change_id
        ? await store.getChange(change.change_id)
        : await store.getLatestUndoableChange();
      if (!target || target.undone_at !== null) {
        return tap === 'check'
          ? { status: 'no_tap_needed' }
          : { status: 'not_found', summary: 'No undoable change found.' };
      }
      if (willUndoLower(target.before_json, target.after_json) && tap !== 'given') {
        return {
          status: 'needs_tap',
          summary: change.summary ?? `Undo change ${target.id} (${target.op})`,
          metadata: { change_id: target.id, op: target.op },
        };
      }
      if (tap === 'check') return { status: 'no_tap_needed' };
      const undone = await store.undoOwnerRuleChange(target.id, nowMs());
      return {
        status: 'applied',
        affected: undone.affected_item_count,
        changeId: undone.undone ? target.id : undefined,
        summary: undone.undone
          ? `Undid change ${target.id}.`
          : `Change ${target.id} could not be undone.`,
      };
    });

  const executor: ManageExecutor = {
    handles(operation: ManageOperation): boolean {
      if (operation.action === 'undo') return true;
      return (
        operation.action === 'privacy' &&
        (operation.op === 'set_item_level' ||
          operation.op === 'set_rule' ||
          operation.op === 'remove_rule' ||
          operation.op === 'list_rules')
      );
    },
    async execute(operation, caller, tap): Promise<ManageExecution> {
      const actor = actorForCaller(caller);
      if (operation.action === 'privacy' && operation.op === 'list_rules') {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const rules = await store.listOwnerRules({
          target_kind: operation.target_kind,
          target_id: operation.target_id,
        });
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'privacy',
            summary: `Found ${rules.length} owner rule(s).`,
            rules,
          },
        };
      }

      let change: OwnerRuleChange;
      let opLabel: string;
      if (operation.action === 'undo') {
        change = { kind: 'undo', change_id: operation.change_id };
        opLabel = 'undo';
      } else if (operation.action === 'privacy' && operation.op === 'remove_rule') {
        if (!operation.rule_id)
          throw new EngineApiError('bad_request', 'remove_rule requires rule_id.');
        change = { kind: 'delete_rule', rule_id: operation.rule_id };
        opLabel = 'remove_rule';
      } else if (operation.action === 'privacy') {
        const targetKind = operation.op === 'set_item_level' ? 'item' : operation.target_kind;
        const targetId =
          operation.op === 'set_item_level' ? operation.item_id : operation.target_id;
        if (
          !targetKind ||
          !targetId ||
          operation.level === undefined ||
          !isOwnerSelectableLevel(operation.level)
        ) {
          throw new EngineApiError(
            'bad_request',
            `${operation.op} requires target and valid level.`,
          );
        }
        change = {
          kind: 'set_rule',
          rule: {
            target_kind: targetKind,
            target_id: targetId,
            rule_kind: 'tier',
            tier: operation.level,
            source_origin: originForCaller(caller),
          },
        };
        opLabel = operation.op;
      } else {
        throw new EngineApiError('bad_request', `Unsupported operation: ${operation.action}`);
      }

      const step = await runRuleChange(change, actor, tap, opLabel);
      if (step.status === 'needs_tap') {
        return {
          status: 'needs_tap',
          kind: 'lower_level',
          summary: step.summary,
          metadata: step.metadata,
        };
      }
      if (step.status === 'no_tap_needed') return { status: 'no_tap_needed' };
      if (operation.action === 'undo') {
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'undo',
            summary: step.summary,
            undone_change_id: step.status === 'applied' ? step.changeId : undefined,
          },
        };
      }
      return {
        status: 'settled',
        outcome: {
          status: 'done',
          action: 'privacy',
          summary: step.summary,
          change_id: step.status === 'applied' ? step.changeId : undefined,
          detail:
            step.status === 'applied'
              ? { rule_id: step.ruleId, affected_item_count: step.affected }
              : undefined,
        },
      };
    },
  };

  const writer: OwnerRuleWriter = {
    async apply(change: OwnerRuleChange, caller: CallerContext): Promise<OwnerRuleApplyResult> {
      if (!isOwnerTurnCaller(caller)) {
        return { status: 'refused', reason: 'Owner rules may only be changed on an owner turn.' };
      }
      const now = nowMs();
      const callerKey = callerBindingKey(caller);
      const requestHash = hashGateRequest(
        'owner_rule',
        change as unknown as Record<string, unknown>,
      );
      const approved = approvals.findApprovedUnconsumed(callerKey, requestHash, now);
      const step = await runRuleChange(
        change,
        actorForCaller(caller),
        approved ? 'given' : 'none',
        change.kind,
      );
      if (step.status === 'needs_tap') {
        const pending = approvals.getOrCreatePending({
          callerKey,
          callerLabel: `${caller.surface}:${caller.surface_token_id}`,
          requestHash,
          kind: 'lower_level',
          summary: step.summary,
          metadata: step.metadata,
          nowMs: now,
        });
        return { status: 'needs_approval', approval_id: pending.approval_id };
      }
      if (step.status === 'not_found') return { status: 'refused', reason: step.summary };
      if (step.status === 'applied') {
        if (approved) approvals.consumeApproved(approved.approval_id);
        return {
          status: 'applied',
          affected_item_count: step.affected,
          change_id: step.changeId ?? '',
        };
      }
      return { status: 'refused', reason: 'No rule change applied.' };
    },
  };

  return { writer, executor };
}
