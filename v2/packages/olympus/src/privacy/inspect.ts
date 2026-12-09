// Privacy inspection (`inspect_item`): reports an item's level, tier_source, and deciding rule
// from one consistent state, reading only rules that can apply to the item.

import {
  LEVEL_SECRET,
  levelLabel,
  type FolderCard,
  type ItemFilter,
  type Limits,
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

function requireVisible(item: ScopedItem | null): ScopedItem {
  if (!item || item.status !== 'live' || item.tier === LEVEL_SECRET) {
    throw new EngineApiError('not_found', 'Item not found');
  }
  return item;
}

function formatInspection(
  item: ScopedItem,
  rule: OwnerRule | null,
): { readonly summary: string; readonly detail: InspectItemDetail } {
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

export async function inspectItemPrivacy(
  store: Store,
  scope: ReadScope,
  limits: Limits,
  itemId: string,
): Promise<{ readonly summary: string; readonly detail: InspectItemDetail }> {
  const findRule = async (
    targetKind: OwnerRuleTargetKind,
    targetId: string,
  ): Promise<OwnerRule | null> => {
    const { rules } = await store.listOwnerRules(
      { target_kind: targetKind, target_id: targetId, rule_kind: 'tier' },
      { limit: 1 },
    );
    return rules[0]?.tier != null ? rules[0] : null;
  };

  const findFolderRule = async (folderId: string): Promise<OwnerRule | null> => {
    let best: OwnerRule | null = null;
    let cursor: string | undefined;
    for (;;) {
      const page = await store.listOwnerRules(
        { target_id: folderId, rule_kind: 'tier' },
        { limit: limits.STORE_PAGE_ROWS, ...(cursor ? { cursor } : {}) },
      );
      for (const r of page.rules) {
        if (FOLDER_KINDS.has(r.target_kind) && r.tier !== null) best = higherRule(best, r);
      }
      if (!page.next_cursor) return best;
      cursor = page.next_cursor;
    }
  };

  const windowOf = (item: ScopedItem): ItemFilter => ({
    account_id: item.account_id,
    date_field: 'saved_at',
    after: item.saved_at,
    before: item.saved_at,
  });

  const matches = async (item: ScopedItem, extra: ItemFilter): Promise<boolean> => {
    let cursor: string | undefined;
    for (;;) {
      const page = await store.listItems(scope, {
        filter: { ...windowOf(item), ...extra },
        limit: limits.LIST_MAX_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      if (page.items.some((row) => row.id === item.id)) return true;
      if (!page.next_cursor) return false;
      cursor = page.next_cursor;
    }
  };

  const listFolders = async (filter: ItemFilter): Promise<FolderCard[]> => {
    const out: FolderCard[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await store.listFolders(scope, {
        filter,
        limit: limits.LIST_MAX_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      out.push(...page.folders);
      if (!page.next_cursor) return out;
      cursor = page.next_cursor;
    }
  };

  const walkFolder = async (start: FolderCard): Promise<OwnerRule | null> => {
    const seen = new Set<string>();
    let cur: FolderCard | null = start;
    while (cur && !seen.has(cur.folder_id)) {
      seen.add(cur.folder_id);
      const hit = await findFolderRule(cur.folder_id);
      if (hit) return hit;
      if (!cur.parent_folder_id) return null;
      const parents = await listFolders({
        account_id: cur.account_id,
        folder: cur.parent_folder_id,
      });
      cur = parents.find((f) => f.folder_id === cur!.parent_folder_id) ?? null;
    }
    return null;
  };

  const walkConversation = async (
    accountId: string,
    startId: string,
  ): Promise<OwnerRule | null> => {
    const seen = new Set<string>();
    let curId: string | null = startId;
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const hit = await findRule('conversation', curId);
      if (hit) return hit;
      const { conversations } = await store.listConversations(scope, {
        filter: { account_id: accountId, conversation_id: curId },
        limit: 1,
      });
      curId =
        conversations.find((c) => c.conversation_id === curId)?.parent_conversation_id ?? null;
    }
    return null;
  };

  const resolveGrouping = async (item: ScopedItem): Promise<OwnerRule | null> => {
    let best: OwnerRule | null = null;
    if (item.folder_names.length > 0) {
      const names = new Set(item.folder_names);
      const cands = (await listFolders(windowOf(item))).filter((f) => names.has(f.name));
      const counts = new Map<string, number>();
      for (const f of cands) counts.set(f.name, (counts.get(f.name) ?? 0) + 1);
      for (const f of cands) {
        if ((counts.get(f.name) ?? 0) > 1 && !(await matches(item, { folder: f.folder_id }))) {
          continue;
        }
        const hit = await walkFolder(f);
        if (hit) best = higherRule(best, hit);
      }
    }
    if (item.conversation_id) {
      const hit = await walkConversation(item.account_id, item.conversation_id);
      if (hit) best = higherRule(best, hit);
    }
    const personIds = new Set<string>();
    if (item.resolved_sender?.person_id) personIds.add(item.resolved_sender.person_id);
    const { buckets } = await store.countItems(scope, windowOf(item), 'person');
    for (const b of buckets) {
      if (!personIds.has(b.key) && (await matches(item, { person: b.key }))) personIds.add(b.key);
    }
    for (const pid of personIds) {
      const hit = await findRule('person', pid);
      if (hit) best = higherRule(best, hit);
    }
    return best;
  };

  const resolveDeciding = async (item: ScopedItem): Promise<OwnerRule | null> => {
    const direct = await findRule('item', item.id);
    if (item.tier_source === 'manual') return direct;

    const own =
      direct ??
      (await resolveGrouping(item)) ??
      (await findRule('account', item.account_id)) ??
      (await findRule('source', item.source));

    let anc: OwnerRule | null = null;
    const seen = new Set<string>([item.id]);
    let curId = item.parent_item_id;
    while (curId && !seen.has(curId)) {
      seen.add(curId);
      const r = await findRule('item', curId);
      if (r) anc = higherRule(anc, r);
      curId = (await store.getItem(scope, curId))?.parent_item_id ?? null;
    }
    return anc && (!own || (anc.tier ?? -1) > (own.tier ?? -1)) ? anc : own;
  };

  const first = requireVisible(await store.getItem(scope, itemId));
  if (first.tier_source !== 'manual' && first.tier_source !== 'owner_rule') {
    return formatInspection(first, null);
  }
  const candidate = await resolveDeciding(first);
  const second = requireVisible(await store.getItem(scope, itemId));
  const unchanged = second.tier === first.tier && second.tier_source === first.tier_source;
  return formatInspection(second, unchanged && candidate?.tier === second.tier ? candidate : null);
}
