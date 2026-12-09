// Privacy inspection (`inspect_item`): formats the store's single-statement level explanation
// (Amendment 48). Secret, non-live, and missing items answer not_found.

import {
  LEVEL_SECRET,
  levelLabel,
  type ItemLevelReason,
  type OwnerRule,
  type ReadScope,
  type Store,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';

export interface InspectItemDetail {
  readonly item_id: string;
  readonly status: ItemLevelReason['status'];
  readonly level: ItemLevelReason['tier'];
  readonly level_label: string;
  readonly tier_source: ItemLevelReason['tier_source'];
  readonly rule: OwnerRule | null;
  readonly model: string | null;
  readonly judge_version: string | null;
}

export async function inspectItemPrivacy(
  store: Store,
  scope: ReadScope,
  itemId: string,
): Promise<{ readonly summary: string; readonly detail: InspectItemDetail }> {
  const reason = await store.explainItemLevel(scope, itemId);
  if (!reason || reason.status !== 'live' || reason.tier === LEVEL_SECRET) {
    throw new EngineApiError('not_found', 'Item not found');
  }
  const label = levelLabel(reason.tier);
  const summary = reason.rule
    ? `Item is ${label} (${reason.tier_source}) via ${reason.rule.target_kind} rule ${reason.rule.id}.`
    : reason.tier_source === 'judge' && reason.tier_model
      ? `Item is ${label} (judged by ${reason.tier_model}).`
      : `Item is ${label} (${reason.tier_source}).`;

  return {
    summary,
    detail: {
      item_id: reason.item_id,
      status: reason.status,
      level: reason.tier,
      level_label: label,
      tier_source: reason.tier_source,
      rule: reason.rule,
      model: reason.tier_model,
      judge_version: reason.judge_version,
    },
  };
}
