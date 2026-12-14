// OwnerRuleWriter and privacy/undo ManageExecutor backed by Store atomic rule methods (A.5, A.7, A9, A24, A41, Wall 3).

import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  type CallerContext,
  type ChangeActor,
  type Level,
  type Limits,
  type OwnerRule,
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
import { mintCallerScope } from './scope.ts';
import { isOwnerContext } from './turn.ts';

interface RuleTargetInfo {
  readonly label: string;
  readonly subtitle?: string;
  readonly source?: string;
  readonly viewable?: boolean;
}

const RULE_INFO_BATCH = 50; // number-ok: bounded batch lookup size for rule target titles
const SHORT_ID_CHARS = 12; // number-ok: abbreviated ID length for missing targets

async function resolveRuleTargetInfo(
  store: Store,
  rules: readonly OwnerRule[],
  caller: CallerContext,
): Promise<Readonly<Record<string, RuleTargetInfo>>> {
  const info: Record<string, RuleTargetInfo> = {};
  if (rules.length === 0) return info;
  const isHumanSurface = caller.surface === 'dashboard' || caller.surface === 'cli';
  const scope = mintCallerScope(
    'gate:list_rules',
    LEVEL_SECURE,
    'resolve owner rule target titles',
  );

  const itemIds = [
    ...new Set(rules.filter((r) => r.target_kind === 'item').map((r) => r.target_id)),
  ];
  const itemMap = new Map<string, Awaited<ReturnType<Store['getItems']>>[number]>();
  for (let i = 0; i < itemIds.length; i += RULE_INFO_BATCH) {
    const batch = await store.getItems(scope, itemIds.slice(i, i + RULE_INFO_BATCH));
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
          subtitle: `Item ${r.target_id.slice(0, SHORT_ID_CHARS)}…`,
        };
        continue;
      }
      if (!isHumanSurface && it.tier >= LEVEL_SECURE) {
        info[r.id] = {
          label: 'Protected item (Confidential)',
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
        accountCache.set(r.target_id, await store.getAccount(r.target_id));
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
        personCache.set(r.target_id, await store.getPersonWithIdentities(r.target_id));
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
        const res = await store.listConversations(scope, {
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
        const res = await store.listFolders(scope, {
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
          operation.target_kind !== undefined ||
          operation.target_id !== undefined ||
          operation.exclude_source_origin !== undefined
            ? {
                ...(operation.target_kind !== undefined
                  ? { target_kind: operation.target_kind }
                  : {}),
                ...(operation.target_id !== undefined ? { target_id: operation.target_id } : {}),
                ...(operation.exclude_source_origin !== undefined
                  ? { exclude_source_origin: operation.exclude_source_origin }
                  : {}),
              }
            : null;
        const page = await store.listOwnerRules(filter, {
          limit: rawLimit ?? limits.LIST_DEFAULT_LIMIT,
          ...(operation.cursor !== undefined ? { cursor: operation.cursor } : {}),
        });
        const targetInfo = await resolveRuleTargetInfo(store, page.rules, caller);
        return {
          status: 'settled',
          outcome: {
            status: 'done',
            action: 'privacy',
            summary: `Found ${page.rules.length} owner rule(s).`,
            rules: page.rules,
            detail: { target_info: targetInfo },
            ...(page.next_cursor ? { next_cursor: page.next_cursor } : {}),
          },
        };
      }

      const { change, opLabel } = toRuleChange(operation, caller);
      const step = await runChange(change, actorFor(caller), tap, opLabel);
      if (step.status === 'needs_tap') return { ...step, kind: 'lower_level' };
      if (step.status === 'no_tap_needed') return step;
      const applied = step.status === 'applied';
      return {
        status: 'settled',
        outcome:
          operation.action === 'undo'
            ? {
                status: 'done',
                action: 'undo',
                summary: step.summary,
                undone_change_id: applied ? step.changeId : undefined,
              }
            : {
                status: 'done',
                action: 'privacy',
                summary: step.summary,
                change_id: applied ? step.changeId : undefined,
                detail: applied
                  ? { rule_id: step.ruleId, affected_item_count: step.affected }
                  : undefined,
              },
      };
    },
  };

  const writer: OwnerRuleWriter = {
    async apply(
      change: OwnerRuleChange,
      caller: CallerContext,
      gateTap?: TapProof,
    ): Promise<OwnerRuleApplyResult> {
      if (!isOwnerContext(caller)) {
        return { status: 'refused', reason: 'Owner rules may only be changed on an owner turn.' };
      }
      const now = nowMs();
      const callerKey = callerBindingKey(caller);
      const requestHash = hashGateRequest(
        'owner_rule',
        change as unknown as Record<string, unknown>,
      );
      const tap: TapProof =
        gateTap === 'given' || approvals.claimApproved(callerKey, requestHash, now)
          ? 'given'
          : 'none';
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
        return {
          status: 'applied',
          affected_item_count: step.affected,
          change_id: step.changeId,
          ...(step.ruleId ? { rule_id: step.ruleId } : {}),
        };
      }
      return {
        status: 'refused',
        reason: step.status === 'not_found' ? step.summary : 'No rule change applied.',
      };
    },
  };

  return { writer, executor };
}
