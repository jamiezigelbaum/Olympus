// Shared delivery wording, URL builders, and withheld-search formatting (Plan 6, R18, R20, A9).

import type { ReadItemPayload, SearchHit, SearchResult } from '@olympus/memory-core';

export const DEFAULT_DASHBOARD_BASE_URL = 'http://127.0.0.1:4173';
export const SECURE_SENT_MARKER = 'Secure, sent at your request';
export const VERBATIM_INSTRUCTION = 'Show this exact text unchanged.';
export const WITHHELD_SECURE_NOTICE = 'Secure, needs your approval';
export const FOURTH_ITEM_REFUSAL =
  'Per-turn raw Secure item limit reached. Use answer to synthesize across many Secure items.';
export const ANSWER_TURN_CAP_HINT =
  'Per-turn Secure answer limit reached. Ask again in the next turn or use read for one item.';
export const MISSING_OWNER_TARGET_REASON =
  'Direct send requires an owner target configured in policy.json.';

export function buildApprovalUrl(baseUrl: string, approvalId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/approvals/${encodeURIComponent(approvalId)}`;
}

export function buildExactTextUrl(
  baseUrl: string,
  item: Pick<ReadItemPayload, 'item_id' | 'start_char' | 'end_char'>,
): string {
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/items/${encodeURIComponent(item.item_id)}/exact?start=${item.start_char}&end=${item.end_char}`;
}

export function formatWithheldSearchNotice(
  hit: Pick<SearchHit, 'secure' | 'snippet'>,
): string | null {
  return hit.secure && hit.snippet === null ? WITHHELD_SECURE_NOTICE : null;
}

export function normalizeSearchDelivery(result: SearchResult): SearchResult {
  const hits = result.hits.map((hit) =>
    hit.secure && hit.snippet === null && hit.heading !== null ? { ...hit, heading: null } : hit,
  );
  return { ...result, hits };
}
