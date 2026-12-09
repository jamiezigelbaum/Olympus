// OwnerRuleWriter and privacy/undo ManageExecutor backed by Store atomic rule methods (A.5, A.7, A9, A24, Wall 3).

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type CallerContext,
  type ChangeActor,
  type Level,
  type OwnerRuleOrigin,
  type Store,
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

function isOwnerSelectableLevel(level: unknown): level is Level {
  return level === LEVEL_PRIVATE || level === LEVEL_SECURE || level === LEVEL_SECRET;
}

function tapPromptForChange(change: OwnerRuleChange): {
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
} {
  if (change.kind === 'set_rule') {
    return {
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
  if (change.kind === 'delete_rule') {
    return {
      summary: change.summary ?? `Remove rule ${change.rule_id}`,
      metadata: { rule_id: change.rule_id },
    };
  }
  return {
    summary:
      change.summary ??
      (change.change_id ? `Undo change ${change.change_id}` : 'Undo latest privacy rule change'),
    metadata: change.change_id ? { change_id: change.change_id } : {},
  };
}

type RuleStepOutcome =
  | {
      readonly status: 'applied';
      readonly affected: number;
      readonly changeId: string;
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

  const runRuleChange = async (
    change: OwnerRuleChange,
    actor: ChangeActor,
    tap: TapProof,
    opLabel: string,
  ): Promise<RuleStepOutcome> => {
    if (
      change.kind === 'set_rule' &&
      change.rule.rule_kind === 'tier' &&
      !isOwnerSelectableLevel(change.rule.tier)
    ) {
      throw new EngineApiError(
        'bad_request',
        'Tier rule requires a valid privacy level (0, 10, 30).',
      );
    }

    if (tap === 'check') {
      const check = await store.checkOwnerRuleChange(change);
      return check.found && check.lowers
        ? { status: 'needs_tap', ...tapPromptForChange(change) }
        : { status: 'no_tap_needed' };
    }

    const res = await store.applyOwnerRuleChange(change, {
      tap,
      actor,
      op: opLabel,
      nowMs: nowMs(),
    });
    if (res.status === 'needs_tap') {
      return { status: 'needs_tap', ...tapPromptForChange(change) };
    }
    if (res.status === 'not_found') {
      return {
        status: 'not_found',
        summary:
          change.kind === 'delete_rule'
            ? `Rule ${change.rule_id} not found.`
            : 'No undoable change found.',
      };
    }
    const summary =
      change.kind === 'set_rule'
        ? `Updated privacy rule for ${change.rule.target_kind} ${change.rule.target_id}.`
        : change.kind === 'delete_rule'
          ? `Removed rule ${change.rule_id}.`
          : `Undid change ${res.change_id}.`;
    return {
      status: 'applied',
      affected: res.affected_item_count,
      changeId: res.change_id,
      ruleId: res.rule?.id,
      summary,
    };
  };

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
        if (!operation.rule_id) {
          throw new EngineApiError('bad_request', 'remove_rule requires rule_id.');
        }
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
      const claimed = approvals.claimApproved(callerKey, requestHash, now);
      const step = await runRuleChange(
        change,
        actorForCaller(caller),
        claimed ? 'given' : 'none',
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
        return {
          status: 'applied',
          affected_item_count: step.affected,
          change_id: step.changeId,
        };
      }
      return { status: 'refused', reason: 'No rule change applied.' };
    },
  };

  return { writer, executor };
}
