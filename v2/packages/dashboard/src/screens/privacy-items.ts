// Privacy > Your items tab (browse/search items and adjust privacy inline).

import { LEVEL_PRIVATE, LEVEL_SECURE, type TierSource } from '@olympus/memory-core';
import {
  escapeHtml,
  formatCount,
  formatDateTime,
  formatSourceTitle,
  tierName,
  tierPillClass,
} from '../html.ts';
import type { OwnerRule } from '../types.ts';
import { renderPrivacyNav, renderPrivacySelect } from './privacy-shared.ts';

export interface PrivacyItemRow {
  readonly item_id: string;
  readonly title: string | null;
  readonly conversation_id: string | null;
  readonly conversation_title: string | null;
  readonly sender_name: string | null;
  readonly source: string;
  readonly media_kind: string;
  readonly timestamp: number;
  readonly secure: boolean;
  readonly tier_source?: TierSource;
  readonly preview?: string | null;
  readonly snippet?: string | null;
}

function formatTierSourceLabel(source: TierSource | undefined): string | null {
  switch (source) {
    case 'pending':
      return 'Waiting to sort';
    case 'owner_rule':
      return 'By rule';
    case 'judge':
      return 'By judge';
    case 'manual':
      return 'Set manually';
    case 'secret_screen':
      return 'Secret screen';
    default:
      return null;
  }
}

const MAX_SNIPPET_CHARS = 140; // number-ok: concise preview length
const MAX_HEADLINE_PREVIEW_CHARS = 96; // number-ok: concise message headline length

function renderItemPrivacySelect(item: PrivacyItemRow, rule?: OwnerRule): string {
  const defaultLabel =
    item.tier_source === 'pending' && item.secure
      ? 'Waiting to sort (Confidential)'
      : item.secure
        ? 'Auto (Confidential)'
        : 'Auto (Internal)';
  return renderPrivacySelect({
    targetKind: 'item',
    targetId: item.item_id,
    currentRule: rule,
    ariaLabel: 'Privacy level for item',
    defaultLabel,
  });
}

function renderConversationPrivacySelect(
  conversationId: string,
  title: string,
  currentRule?: OwnerRule,
): string {
  return renderPrivacySelect({
    targetKind: 'conversation',
    targetId: conversationId,
    currentRule,
    ariaLabel: `Privacy default for chat ${title}`,
    prefix: 'Chat: ',
  });
}

function cleanSnippet(raw: string | null | undefined, maxLen: number): string {
  if (!raw) return '';
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatItemHeadline(it: PrivacyItemRow): string {
  const explicitTitle = it.title?.trim();
  if (explicitTitle) return explicitTitle;
  const preview = cleanSnippet(it.snippet || it.preview, MAX_HEADLINE_PREVIEW_CHARS);
  if (preview) return preview;
  if (it.conversation_title?.trim()) return `${it.conversation_title.trim()} (${it.media_kind})`;
  return `Untitled ${it.media_kind}`;
}

type ItemDisplayEntry =
  | { readonly kind: 'single'; readonly item: PrivacyItemRow }
  | {
      readonly kind: 'chat_burst';
      readonly conversation_id: string;
      readonly conversation_title: string;
      readonly source: string;
      readonly items: readonly PrivacyItemRow[];
    };

function groupItemsForDisplay(
  items: readonly PrivacyItemRow[],
  isKeywordSearch: boolean,
): readonly ItemDisplayEntry[] {
  if (isKeywordSearch) return items.map((item) => ({ kind: 'single', item }));
  const out: ItemDisplayEntry[] = [];
  let i = 0;
  while (i < items.length) {
    const first = items[i]!;
    if (first.conversation_id && !first.title?.trim()) {
      const burst: PrivacyItemRow[] = [first];
      let j = i + 1;
      while (
        j < items.length &&
        items[j]!.conversation_id === first.conversation_id &&
        !items[j]!.title?.trim()
      ) {
        burst.push(items[j]!);
        j += 1;
      }
      if (burst.length >= 2) {
        out.push({
          kind: 'chat_burst',
          conversation_id: first.conversation_id,
          conversation_title: first.conversation_title?.trim() || 'Chat',
          source: first.source,
          items: burst,
        });
        i = j;
        continue;
      }
    }
    out.push({ kind: 'single', item: first });
    i += 1;
  }
  return out;
}

export function renderPrivacyItemsTab(input: {
  readonly items: readonly PrivacyItemRow[];
  readonly itemRules: ReadonlyMap<string, OwnerRule>;
  readonly conversationRules: ReadonlyMap<string, OwnerRule>;
  readonly nextCursor: string | null;
  readonly sources: readonly string[];
  readonly activeQuery: string;
  readonly activeSource: string;
  readonly activeMediaKind: string;
  readonly activePerson?: string;
  readonly activePersonLabel?: string;
}): string {
  const sourceOpts = [
    '<option value="">All sources</option>',
    ...input.sources.map(
      (s) =>
        `<option value="${escapeHtml(s)}"${s === input.activeSource ? ' selected' : ''}>${escapeHtml(formatSourceTitle(s))}</option>`,
    ),
  ].join('');

  const quickTypes: readonly [string, string][] = [
    ['', 'All'],
    ['document', 'Files & docs'],
    ['email', 'Emails'],
    ['text', 'Chats'],
    ['image', 'Images'],
  ];
  const typeChipHref = (mk: string) => {
    const p = new URLSearchParams({ tab: 'items' });
    if (input.activeQuery) p.set('q', input.activeQuery);
    if (input.activeSource) p.set('source', input.activeSource);
    if (mk) p.set('media_kind', mk);
    if (input.activePerson) p.set('person', input.activePerson);
    if (input.activePersonLabel) p.set('person_label', input.activePersonLabel);
    return `/privacy?${p.toString()}`;
  };

  const typeChips = `<div class="chips" style="margin-bottom:12px">
    ${quickTypes
      .map(
        ([mk, label]) =>
          `<a class="chip${input.activeMediaKind === mk ? ' on' : ''}" href="${typeChipHref(mk)}">${escapeHtml(label)}</a>`,
      )
      .join('')}
  </div>`;

  const hasFilters = Boolean(
    input.activeQuery || input.activeSource || input.activeMediaKind || input.activePerson,
  );

  const personChip = input.activePerson
    ? `<div class="filterbar" style="margin-top:0">
         <div class="chips">
           <span class="chip on">Person: ${escapeHtml(input.activePersonLabel || input.activePerson)}</span>
           <a class="chip" href="/privacy?tab=items&amp;q=${encodeURIComponent(input.activeQuery)}&amp;source=${encodeURIComponent(input.activeSource)}&amp;media_kind=${encodeURIComponent(input.activeMediaKind)}">Clear person &times;</a>
         </div>
         <a class="btn sm" href="/privacy?tab=people">&larr; Back to People</a>
       </div>`
    : '';

  const grouped = groupItemsForDisplay(input.items, Boolean(input.activeQuery));

  const rows =
    grouped.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No items match this filter.</div></div></div>'
      : grouped
          .map((entry) => {
            if (entry.kind === 'chat_burst') {
              const convRule = input.conversationRules.get(entry.conversation_id);
              const anyConf = entry.items.some((it) => it.secure);
              const allConf = entry.items.every((it) => it.secure);
              const burstTier =
                convRule && convRule.tier !== null
                  ? convRule.tier
                  : anyConf
                    ? LEVEL_SECURE
                    : LEVEL_PRIVATE;
              const pillText =
                convRule && convRule.tier !== null
                  ? tierName(convRule.tier)
                  : allConf
                    ? 'Confidential'
                    : anyConf
                      ? 'Mixed'
                      : 'Internal';
              const newest = entry.items[0]!;
              const latestPreview = cleanSnippet(newest.preview, MAX_SNIPPET_CHARS);
              const pendingCount = entry.items.filter((it) => it.tier_source === 'pending').length;
              const burstMeta = [
                formatSourceTitle(entry.source),
                formatDateTime(newest.timestamp),
                ...(pendingCount > 0 ? [`${formatCount(pendingCount)} waiting to sort`] : []),
              ].join(' · ');
              const innerRows = entry.items
                .map((it) => {
                  const rule = input.itemRules.get(it.item_id);
                  const msgPreview =
                    cleanSnippet(it.preview, MAX_SNIPPET_CHARS) || `(${it.media_kind} message)`;
                  const who = it.sender_name ? `${it.sender_name}: ` : '';
                  const reasonLabel = formatTierSourceLabel(it.tier_source);
                  const msgMeta = reasonLabel
                    ? `${formatDateTime(it.timestamp)} · ${reasonLabel}`
                    : formatDateTime(it.timestamp);
                  return `<div class="chatburst-item">
                    <div class="chatburst-text">
                      <a class="rowlink" href="/items/${encodeURIComponent(it.item_id)}/exact">${escapeHtml(who + msgPreview)}</a>
                      <div class="chatburst-meta">${escapeHtml(msgMeta)}</div>
                    </div>
                    <div class="sact">
                      ${renderItemPrivacySelect(it, rule)}
                      <span class="actmsg" role="status"></span>
                    </div>
                  </div>`;
                })
                .join('');
              return `<div class="srow nodot">
                <div class="smain">
                  <div class="stitle">
                    <span class="${tierPillClass(burstTier)}">${escapeHtml(pillText)}</span>
                    <span>${escapeHtml(entry.conversation_title)}</span>
                    <span class="sublabel">${formatCount(entry.items.length)} messages</span>
                  </div>
                  <div class="sline">${escapeHtml(burstMeta)}</div>
                  ${latestPreview ? `<div class="itemsnip">${escapeHtml(latestPreview)}</div>` : ''}
                </div>
                <div class="sact">
                  ${renderConversationPrivacySelect(entry.conversation_id, entry.conversation_title, convRule)}
                  <span class="actmsg" role="status"></span>
                </div>
                <details class="chatburst">
                  <summary>Show ${formatCount(entry.items.length)} messages</summary>
                  <div class="chatburst-list">${innerRows}</div>
                </details>
              </div>`;
            }

            const it = entry.item;
            const rule = input.itemRules.get(it.item_id);
            const effectiveTier =
              rule && rule.tier !== null ? rule.tier : it.secure ? LEVEL_SECURE : LEVEL_PRIVATE;
            const headline = formatItemHeadline(it);
            const metaParts = [formatSourceTitle(it.source)];
            if (it.conversation_title?.trim() && it.conversation_title.trim() !== headline) {
              metaParts.push(it.conversation_title.trim());
            }
            if (it.sender_name?.trim()) metaParts.push(it.sender_name.trim());
            const reasonLabel = formatTierSourceLabel(it.tier_source);
            if (reasonLabel) metaParts.push(reasonLabel);
            metaParts.push(formatDateTime(it.timestamp));
            const rawSnip = input.activeQuery ? it.snippet : it.title?.trim() ? it.preview : '';
            const cleanSnip = cleanSnippet(rawSnip, MAX_SNIPPET_CHARS);
            const showSnip = Boolean(cleanSnip && cleanSnip !== headline);

            return `<div class="srow nodot">
              <div class="smain">
                <div class="stitle">
                  <span class="${tierPillClass(effectiveTier)}">${tierName(effectiveTier)}</span>
                  <a class="rowlink" href="/items/${encodeURIComponent(it.item_id)}/exact">${escapeHtml(headline)}</a>
                </div>
                <div class="sline">${escapeHtml(metaParts.join(' · '))}</div>
                ${showSnip ? `<div class="itemsnip">${escapeHtml(cleanSnip)}</div>` : ''}
              </div>
              <div class="sact">
                ${renderItemPrivacySelect(it, rule)}
                <span class="actmsg" role="status"></span>
              </div>
            </div>`;
          })
          .join('');

  const nextParams = new URLSearchParams({ tab: 'items' });
  if (input.activeQuery) nextParams.set('q', input.activeQuery);
  if (input.activeSource) nextParams.set('source', input.activeSource);
  if (input.activeMediaKind) nextParams.set('media_kind', input.activeMediaKind);
  if (input.activePerson) nextParams.set('person', input.activePerson);
  if (input.activePersonLabel) nextParams.set('person_label', input.activePersonLabel);
  if (input.nextCursor) nextParams.set('cursor', input.nextCursor);
  const nextHref = input.nextCursor ? `/privacy?${nextParams.toString()}` : null;

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('items')}
    <p class="pintro">Browse or search your items and adjust privacy levels inline. Items recognized as Secret do not appear here.</p>
    ${personChip}
    ${typeChips}
    <form class="rowform" method="get" action="/privacy" style="margin-bottom:14px">
      <input type="hidden" name="tab" value="items">
      ${input.activeMediaKind ? `<input type="hidden" name="media_kind" value="${escapeHtml(input.activeMediaKind)}">` : ''}
      ${input.activePerson ? `<input type="hidden" name="person" value="${escapeHtml(input.activePerson)}">` : ''}
      ${input.activePersonLabel ? `<input type="hidden" name="person_label" value="${escapeHtml(input.activePersonLabel)}">` : ''}
      <input type="search" name="q" value="${escapeHtml(input.activeQuery)}" placeholder="Search by keyword…" aria-label="Search items by keyword" style="flex:1 1 220px;min-width:180px;padding:7px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--t1);font:inherit" autocomplete="off">
      <select name="source" aria-label="Filter by source">${sourceOpts}</select>
      <button class="btn sm" type="submit">Filter</button>
      ${hasFilters ? '<a class="btn sm" href="/privacy?tab=items">Clear</a>' : ''}
    </form>
    <div class="srows">${rows}</div>
    ${nextHref ? `<div class="pbuttons"><a class="btn sm" href="${nextHref}">Next page &rarr;</a></div>` : ''}
  `;
}
