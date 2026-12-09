// Owner-rule and undo ManageExecutor (Plan 11.6, R29, R38, A.5/A.7, Amendments 11/13/41).
// Routes every owner-rule mutation through OwnerRuleWriter.apply(); never writes rules directly.

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  levelLabel,
  type CallerContext,
  type ItemFilter,
  type Level,
  type Limits,
  type OwnerRuleChange,
  type OwnerRuleTargetKind,
  type ReadScope,
  type Store,
  type TierSource,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type ManageExecution,
  type ManageExecutor,
  type OwnerRuleWriter,
  type TapProof,
} from '../contracts.ts';
import type { ManageOperation, ManagePrivacyOp, ManageResult } from '../engine/api-types.ts';
import { inspectItemPrivacy } from './inspect.ts';

export interface PrivacyExecutorDeps {
  readonly store: Store;
  readonly ruleWriter: OwnerRuleWriter;
  readonly readScope: ReadScope;
  readonly limits: Limits;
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

const settled = (outcome: ManageResult): ManageExecution => ({
  status: 'settled',
  outcome: { status: 'done', ...outcome },
});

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

function needsTap(change: OwnerRuleChange, approvalId?: string): ManageExecution {
  const extra = approvalId !== undefined ? { approval_id: approvalId } : {};
  if (change.kind === 'set_rule') {
    const { target_kind, target_id, tier } = change.rule;
    const label = tier != null ? levelLabel(tier) : 'Judge each item';
    return {
      status: 'needs_tap',
      kind: 'lower_level',
      summary: `Lowering ${target_kind} ${target_id} to ${label} requires owner approval.`,
      metadata: { change_kind: change.kind, target_kind, target_id, tier: tier ?? null, ...extra },
    };
  }
  if (change.kind === 'delete_rule') {
    return {
      status: 'needs_tap',
      kind: 'lower_level',
      summary: `Removing privacy rule ${change.rule_id} requires owner approval.`,
      metadata: { change_kind: change.kind, rule_id: change.rule_id, ...extra },
    };
  }
  const target = change.change_id ? `change ${change.change_id}` : 'the latest change';
  return {
    status: 'needs_tap',
    kind: 'lower_level',
    summary: `Undoing ${target} lowers a privacy level and requires owner approval.`,
    metadata: {
      change_kind: change.kind,
      ...(change.change_id !== undefined ? { change_id: change.change_id } : {}),
      ...extra,
    },
  };
}

function setTierChange(
  targetKind: OwnerRuleTargetKind,
  targetId: string,
  level: Level,
  caller: CallerContext,
): OwnerRuleChange {
  return {
    kind: 'set_rule',
    rule: {
      target_kind: targetKind,
      target_id: targetId,
      rule_kind: 'tier',
      tier: level,
      source_origin: caller.surface === 'dashboard' ? 'dashboard' : 'agent',
    },
    summary: `Set ${targetKind} ${targetId} to ${levelLabel(level)}`,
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
    return setTierChange('item', requireId(op.item_id, 'item_id'), requireLevel(op.level), caller);
  }
  if (op.op === 'set_rule') {
    if (!isTargetKind(op.target_kind)) {
      throw new EngineApiError('bad_request', 'Invalid or missing target_kind');
    }
    return setTierChange(
      op.target_kind,
      requireId(op.target_id, 'target_id'),
      requireLevel(op.level),
      caller,
    );
  }
  if (op.op === 'remove_rule') {
    if (typeof op.rule_id === 'string' && op.rule_id.trim()) {
      return { kind: 'delete_rule', rule_id: op.rule_id, summary: `Remove rule ${op.rule_id}` };
    }
    if (isTargetKind(op.target_kind) && op.target_id?.trim()) {
      const { rules } = await store.listOwnerRules(
        { target_kind: op.target_kind, target_id: op.target_id, rule_kind: 'tier' },
        { limit: 1 },
      );
      return rules[0]
        ? {
            kind: 'delete_rule',
            rule_id: rules[0].id,
            summary: `Remove ${op.target_kind} rule for ${op.target_id}`,
          }
        : null;
    }
    throw new EngineApiError('bad_request', 'rule_id or target_kind and target_id are required');
  }
  throw new EngineApiError('not_found', `Privacy op "${op.op}" not handled`);
}

async function listRulesPage(
  deps: PrivacyExecutorDeps,
  op: ManagePrivacyOp,
  tap: TapProof,
): Promise<ManageExecution> {
  if (op.target_kind !== undefined && !isTargetKind(op.target_kind)) {
    throw new EngineApiError('bad_request', 'Invalid target_kind');
  }
  const maxLimit = Math.min(deps.limits.LIST_MAX_LIMIT, deps.limits.STORE_PAGE_ROWS);
  const limit = op.limit ?? Math.min(deps.limits.LIST_DEFAULT_LIMIT, maxLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new EngineApiError('bad_request', `limit must be an integer between 1 and ${maxLimit}`);
  }
  if (op.cursor !== undefined && (typeof op.cursor !== 'string' || !op.cursor.trim())) {
    throw new EngineApiError('bad_request', 'cursor must be a non-empty string');
  }
  if (tap === 'check') return { status: 'no_tap_needed' };

  const filter =
    op.target_kind !== undefined || op.target_id !== undefined
      ? {
          ...(op.target_kind ? { target_kind: op.target_kind } : {}),
          ...(op.target_id !== undefined ? { target_id: op.target_id } : {}),
        }
      : null;
  let page: Awaited<ReturnType<Store['listOwnerRules']>>;
  try {
    page = await deps.store.listOwnerRules(filter, {
      limit,
      ...(op.cursor !== undefined ? { cursor: op.cursor } : {}),
    });
  } catch (err) {
    if (op.cursor !== undefined && err instanceof Error && /cursor/i.test(err.message)) {
      throw new EngineApiError('bad_request', 'Invalid cursor', undefined, { cause: err });
    }
    throw err;
  }
  return settled({
    action: 'privacy',
    summary: `Found ${page.rules.length} owner rule(s).`,
    rules: page.rules,
    ...(page.next_cursor !== null ? { next_cursor: page.next_cursor } : {}),
  });
}

type AffectedItemSummary = {
  readonly item_id: string;
  readonly level: Level;
  readonly tier_source: TierSource;
};

function targetFilter(targetKind: OwnerRuleTargetKind, targetId: string): ItemFilter | null {
  if (targetKind === 'source') return { source: targetId };
  if (targetKind === 'account') return { account_id: targetId };
  if (targetKind === 'conversation') return { conversation_id: targetId };
  if (targetKind === 'person') return { person: targetId };
  if (targetKind === 'item') return null;
  return { folder: targetId };
}

async function readAffectedItems(
  deps: PrivacyExecutorDeps,
  change: OwnerRuleChange,
  count: number,
): Promise<readonly AffectedItemSummary[] | undefined> {
  if (change.kind !== 'set_rule') return undefined;
  if (count === 0) return [];
  const { target_kind, target_id } = change.rule;
  const filter = targetFilter(target_kind, target_id);
  if (filter === null) {
    const row = await deps.store.getItem(deps.readScope, target_id);
    const out: AffectedItemSummary[] = row
      ? [{ item_id: row.id, level: row.tier, tier_source: row.tier_source }]
      : [];
    if (count > out.length) {
      const children = await deps.store.listItems(deps.readScope, {
        filter: { parent_item_id: target_id },
        limit: deps.limits.LIST_MAX_LIMIT,
      });
      for (const c of children.items) {
        out.push({ item_id: c.id, level: c.tier, tier_source: c.tier_source });
      }
    }
    return out;
  }
  const page = await deps.store.listItems(deps.readScope, {
    filter,
    limit: deps.limits.LIST_MAX_LIMIT,
  });
  return page.items.map((row) => ({
    item_id: row.id,
    level: row.tier,
    tier_source: row.tier_source,
  }));
}

export function createPrivacyExecutor(deps: PrivacyExecutorDeps): ManageExecutor {
  return {
    handles: (op) => op.action === 'undo' || (op.action === 'privacy' && PRIVACY_OPS.has(op.op)),

    async execute(op: ManageOperation, caller: CallerContext, tap: TapProof) {
      if (op.action === 'privacy' && op.op === 'list_rules') {
        return listRulesPage(deps, op, tap);
      }
      if (op.action === 'privacy' && op.op === 'inspect_item') {
        const itemId = requireId(op.item_id, 'item_id');
        if (tap === 'check') return { status: 'no_tap_needed' };
        const inspected = await inspectItemPrivacy(deps.store, deps.readScope, itemId);
        return settled({
          action: 'privacy',
          summary: inspected.summary,
          detail: inspected.detail as unknown as Readonly<Record<string, unknown>>,
        });
      }

      const change = await toRuleChange(deps.store, op, caller);
      if (change === null) {
        if (tap === 'check') return { status: 'no_tap_needed' };
        throw new EngineApiError('not_found', 'Owner rule not found');
      }
      if (tap === 'check') {
        const check = await deps.store.checkOwnerRuleChange(change);
        return check.found && check.lowers ? needsTap(change) : { status: 'no_tap_needed' };
      }

      const applied = await deps.ruleWriter.apply(change, caller);
      if (applied.status === 'needs_approval') return needsTap(change, applied.approval_id);
      if (applied.status === 'refused') {
        if (caller.sender_is_owner && (change.kind === 'delete_rule' || change.kind === 'undo')) {
          if (!(await deps.store.checkOwnerRuleChange(change)).found) {
            throw new EngineApiError('not_found', applied.reason);
          }
        }
        throw new EngineApiError('forbidden', applied.reason);
      }

      if (op.action === 'undo') {
        return settled({
          action: 'undo',
          summary: `Undid change ${applied.change_id} (${applied.affected_item_count} item(s) updated).`,
          undone_change_id: applied.change_id,
        });
      }
      const affectedItems = await readAffectedItems(deps, change, applied.affected_item_count);
      return settled({
        action: 'privacy',
        summary: `${change.summary ?? 'Updated privacy rule'} (${applied.affected_item_count} item(s) updated).`,
        change_id: applied.change_id,
        detail: {
          affected_item_count: applied.affected_item_count,
          ...(affectedItems !== undefined ? { affected_items: affectedItems } : {}),
        },
      });
    },
  };
}
