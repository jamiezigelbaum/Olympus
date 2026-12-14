// Owner-rule and undo ManageExecutor (Plan 11.6, R29, R38, A.5/A.7, Amendments 11/13/41).
// Routes every owner-rule mutation through OwnerRuleWriter.apply(); never writes rules directly.

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  levelLabel,
  type CallerContext,
  type Level,
  type Limits,
  type OwnerRuleChange,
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

export interface RuleTargetInfo {
  readonly label: string;
  readonly subtitle?: string;
  readonly source?: string;
  readonly viewable?: boolean;
}

const RULE_INFO_BATCH = 50; // number-ok: bounded batch lookup size for rule target titles
const SHORT_ID_CHARS = 12; // number-ok: abbreviated hex ID display length

async function resolveRuleTargetInfo(
  deps: PrivacyExecutorDeps,
  rules: readonly import('@olympus/memory-core').OwnerRule[],
  caller: CallerContext,
): Promise<Readonly<Record<string, RuleTargetInfo>>> {
  const info: Record<string, RuleTargetInfo> = {};
  const isHumanSurface = caller.surface === 'dashboard' || caller.surface === 'cli';

  const itemIds = [
    ...new Set(rules.filter((r) => r.target_kind === 'item').map((r) => r.target_id)),
  ];
  const itemMap = new Map<string, Awaited<ReturnType<Store['getItems']>>[number]>();
  for (let i = 0; i < itemIds.length; i += RULE_INFO_BATCH) {
    const batch = await deps.store.getItems(deps.readScope, itemIds.slice(i, i + RULE_INFO_BATCH));
    for (const it of batch) itemMap.set(it.id, it);
  }

  const accountCache = new Map<string, Awaited<ReturnType<Store['getAccount']>>>();
  const personCache = new Map<string, Awaited<ReturnType<Store['getPersonWithIdentities']>>>();
  const convCache = new Map<string, { title: string; source: string } | null>();
  const folderCache = new Map<
    string,
    { name: string; path: string | null; source: string } | null
  >();

  for (const r of rules) {
    if (r.target_kind === 'item') {
      const it = itemMap.get(r.target_id);
      if (!it) {
        info[r.id] = {
          label:
            r.tier === LEVEL_SECRET ? 'Protected item (Secret)' : 'Removed or unavailable item',
          subtitle: `Item ID ${r.target_id.slice(0, SHORT_ID_CHARS)}…`,
        };
        continue;
      }
      if (!isHumanSurface && it.tier >= LEVEL_SECURE) {
        info[r.id] = {
          label: 'Protected item (Secure)',
          source: it.source,
          subtitle: `${it.source} · ${it.media_kind}`,
        };
        continue;
      }
      const title =
        it.title?.trim() || it.conversation_title?.trim() || `Untitled ${it.media_kind}`;
      const parts = [it.source, it.media_kind];
      if (it.conversation_title?.trim() && it.conversation_title.trim() !== title) {
        parts.push(it.conversation_title.trim());
      }
      info[r.id] = {
        label: title,
        source: it.source,
        subtitle: parts.join(' · '),
        viewable: true,
      };
      continue;
    }

    if (r.target_kind === 'account') {
      if (!accountCache.has(r.target_id)) {
        accountCache.set(r.target_id, await deps.store.getAccount(r.target_id));
      }
      const acct = accountCache.get(r.target_id);
      info[r.id] = acct
        ? {
            label: acct.display_name || acct.source,
            source: acct.source,
            subtitle: `Account · ${acct.source}`,
          }
        : { label: r.target_id, subtitle: 'Account' };
      continue;
    }

    if (r.target_kind === 'person') {
      if (!personCache.has(r.target_id)) {
        personCache.set(r.target_id, await deps.store.getPersonWithIdentities(r.target_id));
      }
      const person = personCache.get(r.target_id);
      info[r.id] = person
        ? {
            label: person.person.display_name,
            subtitle:
              person.identities.length > 0
                ? `Person · ${person.identities.length} linked handle(s)`
                : 'Person',
          }
        : { label: r.target_id, subtitle: 'Person' };
      continue;
    }

    if (r.target_kind === 'conversation') {
      if (!convCache.has(r.target_id)) {
        const res = await deps.store.listConversations(deps.readScope, {
          filter: { conversation_id: r.target_id },
          limit: 1,
        });
        const conv = res.conversations[0];
        convCache.set(
          r.target_id,
          conv ? { title: conv.title ?? r.target_id, source: conv.source } : null,
        );
      }
      const conv = convCache.get(r.target_id);
      info[r.id] = conv
        ? { label: conv.title, source: conv.source, subtitle: `Chat · ${conv.source}` }
        : { label: r.target_id, subtitle: 'Chat' };
      continue;
    }

    if (
      r.target_kind === 'folder' ||
      r.target_kind === 'label' ||
      r.target_kind === 'tag' ||
      r.target_kind === 'notebook'
    ) {
      if (!folderCache.has(r.target_id)) {
        const res = await deps.store.listFolders(deps.readScope, {
          filter: { folder: r.target_id },
          limit: 1,
        });
        const fld = res.folders[0];
        folderCache.set(
          r.target_id,
          fld ? { name: fld.name, path: fld.path, source: fld.source } : null,
        );
      }
      const fld = folderCache.get(r.target_id);
      info[r.id] = fld
        ? {
            label: fld.path || fld.name,
            source: fld.source,
            subtitle: `${r.target_kind} · ${fld.source}`,
          }
        : { label: r.target_id, subtitle: r.target_kind };
      continue;
    }

    info[r.id] = { label: r.target_id, source: r.target_id, subtitle: 'Whole source' };
  }

  return info;
}

async function listRulesPage(
  deps: PrivacyExecutorDeps,
  op: ManagePrivacyOp,
  caller: CallerContext,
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
  const targetInfo = await resolveRuleTargetInfo(deps, page.rules, caller);
  return settled({
    action: 'privacy',
    summary: `Found ${page.rules.length} owner rule(s).`,
    rules: page.rules,
    detail: { target_info: targetInfo },
    ...(page.next_cursor !== null ? { next_cursor: page.next_cursor } : {}),
  });
}

export function createPrivacyExecutor(deps: PrivacyExecutorDeps): ManageExecutor {
  return {
    handles: (op) => op.action === 'undo' || (op.action === 'privacy' && PRIVACY_OPS.has(op.op)),

    async execute(op: ManageOperation, caller: CallerContext, tap: TapProof) {
      if (op.action === 'privacy' && op.op === 'list_rules') {
        return listRulesPage(deps, op, caller, tap);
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

      const applied = await deps.ruleWriter.apply(change, caller, tap);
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
      return settled({
        action: 'privacy',
        summary: `${change.summary ?? 'Updated privacy rule'} (${applied.affected_item_count} item(s) updated).`,
        change_id: applied.change_id,
        detail: {
          affected_item_count: applied.affected_item_count,
          ...(applied.rule_id ? { rule_id: applied.rule_id } : {}),
          ...(change.kind === 'set_rule' ? { rule: change.rule } : {}),
        },
      });
    },
  };
}
