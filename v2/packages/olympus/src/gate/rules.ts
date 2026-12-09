// OwnerRuleWriter and privacy/undo ManageExecutor backed by Store atomic rule methods (A.5, A.7, A9, A24, A41, Wall 3).

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type CallerContext,
  type ChangeActor,
  type Level,
  type Limits,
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
import { isOwnerContext } from './turn.ts';

const actorFor = (c: CallerContext): ChangeActor =>
  c.surface === 'dashboard' ? 'owner_dashboard' : c.surface === 'cli' ? 'owner_cli' : 'owner_agent';

const isLevel = (v: unknown): v is Level =>
  v === LEVEL_PRIVATE || v === LEVEL_SECURE || v === LEVEL_SECRET;

function tapPrompt(change: OwnerRuleChange) {
  if (change.kind === 'set_rule') {
    const { target_kind, target_id, tier } = change.rule;
    return {
      summary: change.summary ?? `Lower privacy level of ${target_kind} ${target_id}`,
      metadata: { target_kind, target_id, level: tier },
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

function toRuleChange(operation: ManageOperation, caller: CallerContext) {
  if (operation.action === 'undo') {
    return { change: { kind: 'undo' as const, change_id: operation.change_id }, opLabel: 'undo' };
  }
  if (operation.action === 'privacy' && operation.op === 'remove_rule') {
    if (!operation.rule_id)
      throw new EngineApiError('bad_request', 'remove_rule requires rule_id.');
    return {
      change: { kind: 'delete_rule' as const, rule_id: operation.rule_id },
      opLabel: 'remove_rule',
    };
  }
  if (operation.action === 'privacy') {
    const target_kind = operation.op === 'set_item_level' ? 'item' : operation.target_kind;
    const target_id = operation.op === 'set_item_level' ? operation.item_id : operation.target_id;
    if (!target_kind || !target_id || !isLevel(operation.level)) {
      throw new EngineApiError('bad_request', `${operation.op} requires target and valid level.`);
    }
    return {
      change: {
        kind: 'set_rule' as const,
        rule: {
          target_kind,
          target_id,
          rule_kind: 'tier' as const,
          tier: operation.level,
          source_origin:
            caller.surface === 'dashboard' ? ('dashboard' as const) : ('agent' as const),
        },
      },
      opLabel: operation.op,
    };
  }
  throw new EngineApiError('bad_request', `Unsupported operation: ${operation.action}`);
}

export interface OwnerRuleEngine {
  readonly writer: OwnerRuleWriter;
  readonly executor: ManageExecutor;
}

export function createOwnerRuleEngine(params: {
  readonly store: Store;
  readonly approvals: ApprovalStore;
  readonly limits: Limits;
  readonly nowMs: () => number;
}): OwnerRuleEngine {
  const { store, approvals, limits, nowMs } = params;

  const runChange = async (
    change: OwnerRuleChange,
    actor: ChangeActor,
    tap: TapProof,
    op: string,
  ) => {
    if (
      change.kind === 'set_rule' &&
      change.rule.rule_kind === 'tier' &&
      !isLevel(change.rule.tier)
    ) {
      throw new EngineApiError(
        'bad_request',
        'Tier rule requires a valid privacy level (0, 10, 30).',
      );
    }
    if (tap === 'check') {
      const check = await store.checkOwnerRuleChange(change);
      return check.found && check.lowers
        ? ({ status: 'needs_tap', ...tapPrompt(change) } as const)
        : ({ status: 'no_tap_needed' } as const);
    }
    const res = await store.applyOwnerRuleChange(change, { tap, actor, op, nowMs: nowMs() });
    if (res.status === 'needs_tap') return { status: 'needs_tap', ...tapPrompt(change) } as const;
    if (res.status === 'not_found') {
      const summary =
        change.kind === 'delete_rule'
          ? `Rule ${change.rule_id} not found.`
          : 'No undoable change found.';
      return { status: 'not_found', summary } as const;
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
    } as const;
  };

  const PRIVACY_OPS = new Set(['set_item_level', 'set_rule', 'remove_rule', 'list_rules']);

  const executor: ManageExecutor = {
    handles: (op: ManageOperation): boolean =>
      op.action === 'undo' || (op.action === 'privacy' && PRIVACY_OPS.has(op.op)),

    async execute(operation, caller, tap): Promise<ManageExecution> {
      if (operation.action === 'privacy' && operation.op === 'list_rules') {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const rawLimit = operation.limit;
        if (
          rawLimit !== undefined &&
          (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > limits.LIST_MAX_LIMIT)
        ) {
          throw new EngineApiError(
            'bad_request',
            `limit must be an integer between 1 and ${limits.LIST_MAX_LIMIT}.`,
          );
        }
        const filter =
          operation.target_kind !== undefined || operation.target_id !== undefined
            ? { target_kind: operation.target_kind, target_id: operation.target_id }
            : null;
        const page = await store.listOwnerRules(filter, {
          limit: rawLimit ?? limits.LIST_DEFAULT_LIMIT,
          ...(operation.cursor !== undefined ? { cursor: operation.cursor } : {}),
        });
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'privacy',
            summary: `Found ${page.rules.length} owner rule(s).`,
            rules: page.rules,
            ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}),
          },
        };
      }

      const { change, opLabel } = toRuleChange(operation, caller);
      const step = await runChange(change, actorFor(caller), tap, opLabel);
      if (step.status === 'needs_tap') {
        return {
          status: 'needs_tap',
          kind: 'lower_level',
          summary: step.summary,
          metadata: step.metadata,
        };
      }
      if (step.status === 'no_tap_needed') return { status: 'no_tap_needed' };
      const applied = step.status === 'applied';
      const outcome =
        operation.action === 'undo'
          ? {
              status: 'done' as const,
              action: 'undo' as const,
              summary: step.summary,
              undone_change_id: applied ? step.changeId : undefined,
            }
          : {
              status: 'done' as const,
              action: 'privacy' as const,
              summary: step.summary,
              change_id: applied ? step.changeId : undefined,
              detail: applied
                ? { rule_id: step.ruleId, affected_item_count: step.affected }
                : undefined,
            };
      return { status: 'settled', outcome };
    },
  };

  const writer: OwnerRuleWriter = {
    async apply(change: OwnerRuleChange, caller: CallerContext): Promise<OwnerRuleApplyResult> {
      if (!isOwnerContext(caller)) {
        return { status: 'refused', reason: 'Owner rules may only be changed on an owner turn.' };
      }
      const now = nowMs();
      const callerKey = callerBindingKey(caller);
      const requestHash = hashGateRequest(
        'owner_rule',
        change as unknown as Record<string, unknown>,
      );
      const tap: TapProof = approvals.claimApproved(callerKey, requestHash, now) ? 'given' : 'none';
      const step = await runChange(change, actorFor(caller), tap, change.kind);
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
      if (step.status === 'applied') {
        return { status: 'applied', affected_item_count: step.affected, change_id: step.changeId };
      }
      return {
        status: 'refused',
        reason: step.status === 'not_found' ? step.summary : 'No rule change applied.',
      };
    },
  };

  return { writer, executor };
}
