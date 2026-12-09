// Owner-rule and undo ManageExecutor (Plan 11.6, R29, R38, A.5/A.7, Amendments 11/13).
// Routes every owner-rule mutation through OwnerRuleWriter.apply(); never writes rules directly.

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  levelLabel,
  type CallerContext,
  type Level,
  type OwnerRuleChange,
  type OwnerRuleOrigin,
  type OwnerRuleTargetKind,
  type ReadScope,
  type Store,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type ManageExecution,
  type ManageExecutor,
  type OwnerRuleWriter,
  type TapProof,
} from '../contracts.ts';
import type { ManageOperation, ManagePrivacyOp } from '../engine/api-types.ts';
import { inspectItemPrivacy } from './inspect.ts';

export interface PrivacyExecutorDeps {
  readonly store: Store;
  readonly ruleWriter: OwnerRuleWriter;
  readonly readScope: ReadScope;
}

const PRIVACY_OPS = new Set<ManagePrivacyOp['op']>([
  'set_item_level',
  'set_rule',
  'remove_rule',
  'inspect_item',
  'list_rules',
]);

const TARGET_KINDS = new Set<OwnerRuleTargetKind>([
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

const isTargetKind = (v: unknown): v is OwnerRuleTargetKind =>
  typeof v === 'string' && TARGET_KINDS.has(v as OwnerRuleTargetKind);

const originFor = (caller: CallerContext): OwnerRuleOrigin =>
  caller.surface === 'dashboard' ? 'dashboard' : 'agent';

function requireId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new EngineApiError('bad_request', `${field} is required`);
  }
  return value;
}

function requireLevel(value: unknown): Level {
  if (value === LEVEL_PRIVATE || value === LEVEL_SECURE || value === LEVEL_SECRET) return value;
  throw new EngineApiError('bad_request', 'level must be Private (0), Secure (10), or Secret (30)');
}

function tapPromptFor(change: OwnerRuleChange): {
  readonly summary: string;
  readonly metadata: Readonly<Record<string, unknown>>;
} {
  if (change.kind === 'set_rule') {
    const label =
      change.rule.tier !== undefined && change.rule.tier !== null
        ? levelLabel(change.rule.tier)
        : 'Judge each item';
    return {
      summary: `Lowering ${change.rule.target_kind} ${change.rule.target_id} to ${label} requires owner approval.`,
      metadata: {
        change_kind: change.kind,
        target_kind: change.rule.target_kind,
        target_id: change.rule.target_id,
        tier: change.rule.tier ?? null,
      },
    };
  }
  if (change.kind === 'delete_rule') {
    return {
      summary: `Removing privacy rule ${change.rule_id} requires owner approval.`,
      metadata: { change_kind: change.kind, rule_id: change.rule_id },
    };
  }
  return {
    summary: change.change_id
      ? `Undoing change ${change.change_id} lowers a privacy level and requires owner approval.`
      : 'Undoing the latest change lowers a privacy level and requires owner approval.',
    metadata: {
      change_kind: change.kind,
      ...(change.change_id !== undefined ? { change_id: change.change_id } : {}),
    },
  };
}

async function toRuleChange(
  store: Store,
  op: ManageOperation,
  caller: CallerContext,
): Promise<OwnerRuleChange | null> {
  if (op.action === 'undo') {
    if (op.change_id !== undefined && !op.change_id.trim()) {
      throw new EngineApiError('bad_request', 'change_id must be non-empty when provided');
    }
    return {
      kind: 'undo',
      ...(op.change_id !== undefined ? { change_id: op.change_id } : {}),
      summary: op.change_id ? `Undo change ${op.change_id}` : 'Undo latest change',
    };
  }
  if (op.action !== 'privacy') {
    throw new EngineApiError('not_found', `Manage action "${op.action}" not handled`);
  }
  if (op.op === 'set_item_level') {
    const itemId = requireId(op.item_id, 'item_id');
    const level = requireLevel(op.level);
    return {
      kind: 'set_rule',
      rule: {
        target_kind: 'item',
        target_id: itemId,
        rule_kind: 'tier',
        tier: level,
        source_origin: originFor(caller),
      },
      summary: `Set item ${itemId} to ${levelLabel(level)}`,
    };
  }
  if (op.op === 'set_rule') {
    if (!isTargetKind(op.target_kind)) {
      throw new EngineApiError('bad_request', 'Invalid or missing target_kind');
    }
    const targetId = requireId(op.target_id, 'target_id');
    const level = requireLevel(op.level);
    return {
      kind: 'set_rule',
      rule: {
        target_kind: op.target_kind,
        target_id: targetId,
        rule_kind: 'tier',
        tier: level,
        source_origin: originFor(caller),
      },
      summary: `Set ${op.target_kind} ${targetId} to ${levelLabel(level)}`,
    };
  }
  if (op.op === 'remove_rule') {
    if (typeof op.rule_id === 'string' && op.rule_id.trim()) {
      return { kind: 'delete_rule', rule_id: op.rule_id, summary: `Remove rule ${op.rule_id}` };
    }
    if (isTargetKind(op.target_kind) && op.target_id?.trim()) {
      const [matched] = await store.listOwnerRules({
        target_kind: op.target_kind,
        target_id: op.target_id,
        rule_kind: 'tier',
      });
      if (!matched) return null;
      return {
        kind: 'delete_rule',
        rule_id: matched.id,
        summary: `Remove ${op.target_kind} rule for ${op.target_id}`,
      };
    }
    throw new EngineApiError('bad_request', 'rule_id or target_kind and target_id are required');
  }
  throw new EngineApiError('not_found', `Privacy op "${op.op}" not handled`);
}

export function createPrivacyExecutor(deps: PrivacyExecutorDeps): ManageExecutor {
  return {
    handles(operation: ManageOperation): boolean {
      return (
        operation.action === 'undo' ||
        (operation.action === 'privacy' && PRIVACY_OPS.has(operation.op))
      );
    },

    async execute(
      operation: ManageOperation,
      caller: CallerContext,
      tap: TapProof,
    ): Promise<ManageExecution> {
      if (operation.action === 'privacy' && operation.op === 'list_rules') {
        if (operation.target_kind !== undefined && !isTargetKind(operation.target_kind)) {
          throw new EngineApiError('bad_request', 'Invalid target_kind');
        }
        if (tap === 'check') return { status: 'no_tap_needed' };
        const filter =
          operation.target_kind !== undefined || operation.target_id !== undefined
            ? {
                ...(operation.target_kind ? { target_kind: operation.target_kind } : {}),
                ...(operation.target_id !== undefined ? { target_id: operation.target_id } : {}),
              }
            : undefined;
        const rules = await deps.store.listOwnerRules(filter);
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

      if (operation.action === 'privacy' && operation.op === 'inspect_item') {
        const itemId = requireId(operation.item_id, 'item_id');
        if (tap === 'check') return { status: 'no_tap_needed' };
        const inspected = await inspectItemPrivacy(deps.store, deps.readScope, itemId);
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'privacy',
            summary: inspected.summary,
            detail: inspected.detail as unknown as Readonly<Record<string, unknown>>,
          },
        };
      }

      const change = await toRuleChange(deps.store, operation, caller);
      if (change === null) {
        if (tap === 'check') return { status: 'no_tap_needed' };
        throw new EngineApiError('not_found', 'Owner rule not found');
      }

      const prompt = tapPromptFor(change);
      if (tap === 'check') {
        const check = await deps.store.checkOwnerRuleChange(change);
        return check.found && check.lowers
          ? {
              status: 'needs_tap',
              kind: 'lower_level',
              summary: prompt.summary,
              metadata: prompt.metadata,
            }
          : { status: 'no_tap_needed' };
      }

      const applied = await deps.ruleWriter.apply(change, caller);
      if (applied.status === 'needs_approval') {
        return {
          status: 'needs_tap',
          kind: 'lower_level',
          summary: prompt.summary,
          metadata: { ...prompt.metadata, approval_id: applied.approval_id },
        };
      }
      if (applied.status === 'refused') {
        if (!caller.sender_is_owner) throw new EngineApiError('forbidden', applied.reason);
        if (change.kind === 'delete_rule' || change.kind === 'undo') {
          const check = await deps.store.checkOwnerRuleChange(change);
          if (!check.found) throw new EngineApiError('not_found', applied.reason);
        }
        throw new EngineApiError('forbidden', applied.reason);
      }

      if (operation.action === 'undo') {
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'undo',
            summary: `Undid change ${applied.change_id} (${applied.affected_item_count} item(s) updated).`,
            undone_change_id: applied.change_id,
          },
        };
      }
      return {
        status: 'settled',
        outcome: {
          status: 'done',
          action: 'privacy',
          summary: `${change.summary ?? 'Updated privacy rule'} (${applied.affected_item_count} item(s) updated).`,
          change_id: applied.change_id,
          detail: { affected_item_count: applied.affected_item_count },
        },
      };
    },
  };
}
