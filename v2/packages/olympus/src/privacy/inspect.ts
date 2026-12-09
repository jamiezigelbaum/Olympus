// Privacy inspection (`inspect_item`): reports an item's level, tier_source, and deciding rule
// using existing Store reads only. Missing, removed, or Secret items answer as not found.

import {
  LEVEL_SECRET,
  levelLabel,
  type FolderCard,
  type ItemFilter,
  type OwnerRule,
  type OwnerRuleTargetKind,
  type ReadScope,
  type ScopedItem,
  type Store,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';

const FOLDER_KINDS = new Set<OwnerRuleTargetKind>(['folder', 'label', 'tag', 'notebook']);

export interface InspectItemDetail {
  readonly item_id: string;
  readonly level: ScopedItem['tier'];
  readonly level_label: string;
  readonly tier_source: ScopedItem['tier_source'];
  readonly rule: OwnerRule | null;
  readonly model?: string | null;
  readonly judge_version?: string | null;
}

function higherRule(a: OwnerRule | null, b: OwnerRule): OwnerRule {
  if (a === null || (b.tier ?? -1) > (a.tier ?? -1)) return b;
  return b.tier === a.tier && b.id < a.id ? b : a;
}

async function matchesFilter(
  store: Store,
  scope: ReadScope,
  item: ScopedItem,
  extra: ItemFilter,
): Promise<boolean> {
  let cursor: string | undefined;
  for (;;) {
    const page = await store.listItems(scope, {
      filter: {
        account_id: item.account_id,
        date_field: 'saved_at',
        after: item.saved_at,
        before: item.saved_at,
        ...extra,
      },
      limit: 2,
      ...(cursor ? { cursor } : {}),
    });
    if (page.items.some((row) => row.id === item.id)) return true;
    if (!page.next_cursor) return false;
    cursor = page.next_cursor;
  }
}

async function listFoldersByKey(
  store: Store,
  scope: ReadScope,
  accountId: string,
  folderKey: string,
): Promise<FolderCard[]> {
  const out: FolderCard[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await store.listFolders(scope, {
      filter: { account_id: accountId, folder: folderKey },
      limit: 2,
      ...(cursor ? { cursor } : {}),
    });
    out.push(...page.folders);
    if (!page.next_cursor) return out;
    cursor = page.next_cursor;
  }
}

async function walkFolderRule(
  store: Store,
  scope: ReadScope,
  start: FolderCard,
  byId: ReadonlyMap<string, OwnerRule>,
): Promise<OwnerRule | null> {
  const seen = new Set<string>();
  let cur: FolderCard | null = start;
  while (cur && !seen.has(cur.folder_id)) {
    seen.add(cur.folder_id);
    const direct = byId.get(cur.folder_id);
    if (direct) return direct;
    if (!cur.parent_folder_id) return null;
    const parents = await listFoldersByKey(store, scope, cur.account_id, cur.parent_folder_id);
    cur = parents.find((f) => f.folder_id === cur!.parent_folder_id) ?? null;
  }
  return null;
}

async function walkConversationRule(
  store: Store,
  scope: ReadScope,
  accountId: string,
  startId: string,
  byId: ReadonlyMap<string, OwnerRule>,
): Promise<OwnerRule | null> {
  const seen = new Set<string>();
  let curId: string | null = startId;
  while (curId && !seen.has(curId)) {
    seen.add(curId);
    const direct = byId.get(curId);
    if (direct) return direct;
    const page = await store.listConversations(scope, {
      filter: { account_id: accountId, conversation_id: curId },
      limit: 1,
    });
    curId =
      page.conversations.find((c) => c.conversation_id === curId)?.parent_conversation_id ?? null;
  }
  return null;
}

async function resolveDecidingRule(
  store: Store,
  scope: ReadScope,
  item: ScopedItem,
): Promise<OwnerRule | null> {
  if (item.tier_source !== 'manual' && item.tier_source !== 'owner_rule') return null;

  const rules = (await store.listOwnerRules({ rule_kind: 'tier' })).filter((r) => r.tier !== null);
  const itemRules = new Map<string, OwnerRule>();
  const folderRules = new Map<string, OwnerRule>();
  const convRules = new Map<string, OwnerRule>();
  const personRules: OwnerRule[] = [];
  let accountRule: OwnerRule | null = null;
  let sourceRule: OwnerRule | null = null;

  for (const r of rules) {
    if (r.target_kind === 'item') itemRules.set(r.target_id, r);
    else if (FOLDER_KINDS.has(r.target_kind)) {
      folderRules.set(r.target_id, higherRule(folderRules.get(r.target_id) ?? null, r));
    } else if (r.target_kind === 'conversation') convRules.set(r.target_id, r);
    else if (r.target_kind === 'person') personRules.push(r);
    else if (r.target_kind === 'account' && r.target_id === item.account_id) accountRule = r;
    else if (r.target_kind === 'source' && r.target_id === item.source) sourceRule = r;
  }

  const direct = itemRules.get(item.id) ?? null;
  let grouping: OwnerRule | null = null;

  if (!direct) {
    if (folderRules.size > 0) {
      for (const name of new Set(item.folder_names)) {
        const cands = await listFoldersByKey(store, scope, item.account_id, name);
        for (const f of cands) {
          if (
            (cands.length > 1 || f.name !== name) &&
            !(await matchesFilter(store, scope, item, { folder: f.folder_id }))
          ) {
            continue;
          }
          const matched = await walkFolderRule(store, scope, f, folderRules);
          if (matched) grouping = higherRule(grouping, matched);
        }
      }
    }
    if (convRules.size > 0 && item.conversation_id) {
      const matched = await walkConversationRule(
        store,
        scope,
        item.account_id,
        item.conversation_id,
        convRules,
      );
      if (matched) grouping = higherRule(grouping, matched);
    }
    for (const r of personRules) {
      if (
        item.resolved_sender?.person_id === r.target_id ||
        (await matchesFilter(store, scope, item, { person: r.target_id }))
      ) {
        grouping = higherRule(grouping, r);
      }
    }
  }

  const ownRule = direct ?? grouping ?? accountRule ?? sourceRule;

  let ancRule: OwnerRule | null = null;
  if (item.parent_item_id && itemRules.size > 0) {
    const seen = new Set<string>([item.id]);
    let curId: string | null = item.parent_item_id;
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const r = itemRules.get(curId);
      if (r) ancRule = higherRule(ancRule, r);
      curId = (await store.getItem(scope, curId))?.parent_item_id ?? null;
    }
  }

  if (ancRule && (!ownRule || (ancRule.tier ?? -1) > (ownRule.tier ?? -1))) return ancRule;
  return ownRule;
}

export async function inspectItemPrivacy(
  store: Store,
  scope: ReadScope,
  itemId: string,
): Promise<{ readonly summary: string; readonly detail: InspectItemDetail }> {
  const item = await store.getItem(scope, itemId);
  if (!item || item.status !== 'live' || item.tier === LEVEL_SECRET) {
    throw new EngineApiError('not_found', 'Item not found');
  }
  const rule = await resolveDecidingRule(store, scope, item);
  const label = levelLabel(item.tier);
  const summary = rule
    ? `Item is ${label} (${item.tier_source}) via ${rule.target_kind} rule ${rule.id}.`
    : item.tier_source === 'judge' && item.tier_model
      ? `Item is ${label} (judged by ${item.tier_model}).`
      : `Item is ${label} (${item.tier_source}).`;

  return {
    summary,
    detail: {
      item_id: item.id,
      level: item.tier,
      level_label: label,
      tier_source: item.tier_source,
      rule,
      ...(item.tier_source === 'judge'
        ? { model: item.tier_model, judge_version: item.judge_version }
        : {}),
    },
  };
}
