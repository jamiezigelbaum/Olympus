// Minimal Privacy screens (Plan 10 #3–#6):
// Sub-tabs: Rules | Your items | People | Activity.
// Tier display names: Internal (0), Confidential (10), Secret (30).

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
import {
  escapeHtml,
  formatCount,
  formatDateTime,
  formatSourceTitle,
  tierName,
  tierPillClass,
} from '../html.ts';
import type {
  DashboardAuditEntry,
  DashboardPolicySnapshot,
  OwnerRule,
  PersonListEntry,
  RuleTargetInfo,
} from '../types.ts';

export type PrivacySubTab = 'rules' | 'items' | 'audit' | 'people';
export type RuleFilterKind = 'all' | 'broad' | 'sources' | 'chats_folders' | 'people' | 'items';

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
  readonly preview?: string | null;
  readonly snippet?: string | null;
}

const AVATAR_PALETTE_SIZE = 6; // number-ok: 6 avatar color buckets (.av0-.av5)
const MAX_VISIBLE_HANDLES = 2; // number-ok: compact inline handle preview per person row
const MAX_SNIPPET_CHARS = 140; // number-ok: concise preview length
const MAX_HEADLINE_PREVIEW_CHARS = 96; // number-ok: concise message headline length

function renderPrivacyNav(active: PrivacySubTab): string {
  const tabs: readonly [PrivacySubTab, string][] = [
    ['rules', 'Rules'],
    ['items', 'Your items'],
    ['people', 'People'],
    ['audit', 'Activity'],
  ];
  return `<div class="subtabs">
    ${tabs
      .map(
        ([id, label]) =>
          `<a class="subtab${active === id ? ' on' : ''}" href="/privacy?tab=${id}">${label}</a>`,
      )
      .join('')}
  </div>`;
}

function kindLabel(kind: OwnerRule['target_kind']): string {
  switch (kind) {
    case 'source':
      return 'Source';
    case 'account':
      return 'Account';
    case 'conversation':
      return 'Chat';
    case 'folder':
      return 'Folder';
    case 'label':
      return 'Label';
    case 'tag':
      return 'Tag';
    case 'notebook':
      return 'Notebook';
    case 'person':
      return 'Person';
    case 'item':
      return 'Item';
  }
}

function renderRuleRow(r: OwnerRule, targetInfo: Readonly<Record<string, RuleTargetInfo>>): string {
  const info = targetInfo[r.id];
  const removeOp = JSON.stringify({
    action: 'privacy',
    op: 'remove_rule',
    rule_id: r.id,
  });
  const headline = info?.label
    ? r.target_kind === 'source'
      ? formatSourceTitle(info.label)
      : info.label
    : r.target_kind === 'source'
      ? formatSourceTitle(r.target_id)
      : r.target_id;
  const subParts: string[] = [];
  if (info?.subtitle) {
    const formattedSub = info.source
      ? info.subtitle.replace(info.source, formatSourceTitle(info.source))
      : info.subtitle;
    subParts.push(formattedSub);
  } else {
    subParts.push(kindLabel(r.target_kind));
  }

  const titleHtml =
    r.target_kind === 'item' && info?.viewable
      ? `<a class="rowlink" href="/items/${encodeURIComponent(r.target_id)}/exact">${escapeHtml(headline)}</a>`
      : r.target_kind === 'person'
        ? `<a class="rowlink" href="/privacy?tab=items&amp;person=${encodeURIComponent(r.target_id)}&amp;person_label=${encodeURIComponent(headline)}">${escapeHtml(headline)}</a>`
        : `<span>${escapeHtml(headline)}</span>`;

  return `<div class="srow nodot">
    <div class="smain">
      <div class="stitle">
        <span class="${tierPillClass(r.tier ?? LEVEL_SECURE)}">${tierName(r.tier ?? LEVEL_SECURE)}</span>
        ${titleHtml}
      </div>
      <div class="sline">${escapeHtml(subParts.join(' · '))}</div>
    </div>
    <div class="sact">
      <button class="btn sm" type="button" data-manage-op='${escapeHtml(removeOp)}'>Remove</button>
      <span class="actmsg" role="status"></span>
    </div>
  </div>`;
}

export function renderPrivacyRulesTab(input: {
  readonly policy: DashboardPolicySnapshot;
  readonly broadRules: readonly OwnerRule[];
  readonly itemRules: readonly OwnerRule[];
  readonly migratedItemRuleCount: number;
  readonly targetInfo: Readonly<Record<string, RuleTargetInfo>>;
  readonly activeFilter: RuleFilterKind;
  readonly nextItemCursor: string | null;
}): string {
  const isSendIt = input.policy.secure_send_mode === 'send_it';
  const guidanceText = input.policy.policy_prompt.trim();

  const sourceAcctRules = input.broadRules.filter(
    (r) => r.target_kind === 'source' || r.target_kind === 'account',
  );
  const chatFolderRules = input.broadRules.filter(
    (r) =>
      r.target_kind === 'conversation' ||
      r.target_kind === 'folder' ||
      r.target_kind === 'label' ||
      r.target_kind === 'tag' ||
      r.target_kind === 'notebook',
  );
  const personRules = input.broadRules.filter((r) => r.target_kind === 'person');

  const filters: readonly {
    readonly id: RuleFilterKind;
    readonly label: string;
    readonly count?: string;
  }[] = [
    { id: 'all', label: 'All rules', count: formatCount(input.broadRules.length) },
    { id: 'sources', label: 'Sources', count: formatCount(sourceAcctRules.length) },
    { id: 'chats_folders', label: 'Chats & folders', count: formatCount(chatFolderRules.length) },
    { id: 'people', label: 'People', count: formatCount(personRules.length) },
    ...(input.itemRules.length > 0 || input.activeFilter === 'items'
      ? [
          {
            id: 'items' as const,
            label: 'Manual item rules',
            count: `${formatCount(input.itemRules.length)}${input.nextItemCursor ? '+' : ''}`,
          },
        ]
      : []),
  ];

  const filterBar = `<div class="filterbar">
    <div class="chips" role="navigation" aria-label="Filter rules by kind">
      ${filters
        .map(
          (f) =>
            `<a class="chip${input.activeFilter === f.id ? ' on' : ''}" href="/privacy?tab=rules&amp;kind=${f.id}">${escapeHtml(f.label)}${
              f.count !== undefined ? ` <span class="chipcnt">${escapeHtml(f.count)}</span>` : ''
            }</a>`,
        )
        .join('')}
    </div>
    <a class="btn sm" href="/sources">Edit source rules</a>
  </div>`;

  let rulesBody = '';
  if (input.activeFilter === 'all') {
    const broadHtml =
      input.broadRules.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No source, chat, folder, or person rules yet. Every item is judged individually.</div></div></div>'
        : input.broadRules.map((r) => renderRuleRow(r, input.targetInfo)).join('');
    const itemSummary =
      input.itemRules.length > 0
        ? `<div class="panel" style="margin-top:14px">
             <div class="rowform" style="justify-content:space-between">
               <div class="pnote" style="margin:0">${formatCount(input.itemRules.length)}${input.nextItemCursor ? '+' : ''} manual item override(s) active.</div>
               <a class="btn sm" href="/privacy?tab=rules&amp;kind=items">View overrides &rarr;</a>
             </div>
           </div>`
        : '';

    rulesBody = `
      <div class="srows">${broadHtml}</div>
      ${itemSummary}
    `;
  } else if (input.activeFilter === 'items') {
    const itemHtml =
      input.itemRules.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No manual item overrides yet. You can override any item from Your items.</div></div></div>'
        : input.itemRules.map((r) => renderRuleRow(r, input.targetInfo)).join('');
    const nextHref = input.nextItemCursor
      ? `/privacy?tab=rules&amp;kind=items&amp;cursor=${encodeURIComponent(input.nextItemCursor)}`
      : null;
    rulesBody = `
      <div class="srows">${itemHtml}</div>
      ${nextHref ? `<div class="pbuttons"><a class="btn sm" href="${nextHref}">Next page &rarr;</a></div>` : ''}
    `;
  } else {
    const list =
      input.activeFilter === 'sources'
        ? sourceAcctRules
        : input.activeFilter === 'chats_folders'
          ? chatFolderRules
          : input.activeFilter === 'people'
            ? personRules
            : input.broadRules;
    const html =
      list.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No active rules in this category.</div></div></div>'
        : list.map((r) => renderRuleRow(r, input.targetInfo)).join('');
    rulesBody = `<div class="srows">${html}</div>`;
  }

  const migratedFootnote =
    input.migratedItemRuleCount > 0
      ? `<p class="pnote" style="margin-top:14px">${formatCount(input.migratedItemRuleCount)} item-level classifications carried over automatically from v1 are kept active in the background.</p>`
      : '';

  const askOption = !isSendIt
    ? '<span class="seg-opt on" aria-current="true">✓ Ask me first</span>'
    : `<button class="seg-opt" type="button" data-manage-op='${escapeHtml(
        JSON.stringify({ action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first' }),
      )}'>Ask me first</button>`;
  const sendOption = isSendIt
    ? '<span class="seg-opt on" aria-current="true">✓ Send it</span>'
    : `<button class="seg-opt" type="button" data-manage-op='${escapeHtml(
        JSON.stringify({ action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' }),
      )}'>Send it</button>`;

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('rules')}

    <div class="panel">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <div style="font-weight:600;font-size:var(--fs-row)">When an AI app asks for a Confidential item</div>
          <p class="pnote" style="margin:3px 0 0">
            ${
              isSendIt
                ? 'Currently set to Send it — direct owner chats receive Confidential items with a marker.'
                : 'Currently set to Ask me first — Olympus waits for your approval tap before sending.'
            }
          </p>
        </div>
        <div class="pbuttons">
          <div class="seg" role="group" aria-label="Confidential item handling">
            ${askOption}
            ${sendOption}
          </div>
          <span class="actmsg" role="status"></span>
        </div>
      </div>
    </div>

    <details class="sheet"${guidanceText ? ' open' : ''}>
      <summary>Privacy guidance${guidanceText ? '' : ' (default)'}</summary>
      <div class="sheet-body">
        <p style="margin:0;color:var(--t2);white-space:pre-line">${escapeHtml(
          guidanceText ||
            'Default: every item is judged individually on its own content as Internal, Confidential, or Secret.',
        )}</p>
        <div class="pbuttons" style="margin-top:10px">
          <button class="btn sm" type="button" data-toggle-drawer="edit-guidance-drawer">Edit guidance</button>
          <span class="pnote" style="margin:0">Or tell your agent in plain English.</span>
        </div>
        <div class="inline-drawer" id="edit-guidance-drawer" hidden>
          <form data-guidance-form>
            <textarea name="policy_prompt" rows="6" style="width:100%;margin-bottom:8px" placeholder="Describe in plain English what should be Confidential, Internal, or Secret…">${escapeHtml(guidanceText)}</textarea>
            <div class="pbuttons">
              <button class="btn primary sm" type="submit">Save guidance</button>
              <button class="btn sm" type="button" data-close-drawer="edit-guidance-drawer">Cancel</button>
              <span class="actmsg" role="status"></span>
            </div>
          </form>
        </div>
      </div>
    </details>

    ${filterBar}
    ${rulesBody}
    ${migratedFootnote}
  `;
}

function renderItemPrivacySelect(item: PrivacyItemRow, rule?: OwnerRule): string {
  const currentVal = rule && rule.tier !== null ? String(rule.tier) : 'default';
  const ruleIdAttr = rule ? ` data-rule-id="${escapeHtml(rule.id)}"` : '';
  const autoLabel = item.secure ? 'Auto (Confidential)' : 'Auto (Internal)';
  const opts = [
    ['default', autoLabel],
    [String(LEVEL_PRIVATE), 'Internal'],
    [String(LEVEL_SECURE), 'Confidential'],
    [String(LEVEL_SECRET), 'Secret'],
  ]
    .map(
      ([val, text]) =>
        `<option value="${val}"${val === currentVal ? ' selected' : ''}>${text}</option>`,
    )
    .join('');

  return `<select class="compact-select" aria-label="Privacy level for item" data-privacy-select
    data-target-kind="item"
    data-target-id="${escapeHtml(item.item_id)}"${ruleIdAttr}>${opts}</select>`;
}

function renderConversationPrivacySelect(
  conversationId: string,
  title: string,
  currentRule?: OwnerRule,
): string {
  const currentVal =
    currentRule && currentRule.tier !== null ? String(currentRule.tier) : 'default';
  const ruleIdAttr = currentRule ? ` data-rule-id="${escapeHtml(currentRule.id)}"` : '';
  const opts = [
    ['default', 'Chat: Auto'],
    [String(LEVEL_PRIVATE), 'Chat: Internal'],
    [String(LEVEL_SECURE), 'Chat: Confidential'],
    [String(LEVEL_SECRET), 'Chat: Secret'],
  ]
    .map(
      ([val, text]) =>
        `<option value="${val}"${val === currentVal ? ' selected' : ''}>${text}</option>`,
    )
    .join('');

  return `<select class="compact-select" aria-label="Privacy default for chat ${escapeHtml(title)}" data-privacy-select
    data-target-kind="conversation"
    data-target-id="${escapeHtml(conversationId)}"${ruleIdAttr}>${opts}</select>`;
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
              const innerRows = entry.items
                .map((it) => {
                  const rule = input.itemRules.get(it.item_id);
                  const msgPreview =
                    cleanSnippet(it.preview, MAX_SNIPPET_CHARS) || `(${it.media_kind} message)`;
                  const who = it.sender_name ? `${it.sender_name}: ` : '';
                  return `<div class="chatburst-item">
                    <div class="chatburst-text">
                      <a class="rowlink" href="/items/${encodeURIComponent(it.item_id)}/exact">${escapeHtml(who + msgPreview)}</a>
                      <div class="chatburst-meta">${formatDateTime(it.timestamp)}</div>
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
                  <div class="sline">${escapeHtml(formatSourceTitle(entry.source))} · ${formatDateTime(newest.timestamp)}</div>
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
    <p class="pintro">Browse or search your items and adjust privacy levels inline. Secret items never appear.</p>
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

function friendlyAuditEvent(event: string): string {
  const map: Readonly<Record<string, string>> = {
    read: 'Exact text read',
    answer: 'Cited answer',
    export_original: 'Original file export',
    direct_send: 'Direct send to owner',
    approve: 'Approval granted',
    deny: 'Approval denied',
  };
  return map[event] ?? event.replace(/_/g, ' ');
}

export function renderPrivacyAuditTab(entries: readonly DashboardAuditEntry[]): string {
  const rows =
    entries.length === 0
      ? '<tr><td colspan="5" style="color:var(--t3)">No Confidential disclosures logged yet.</td></tr>'
      : entries
          .map(
            (e) => `<tr>
              <td class="nowrap">${formatDateTime(e.ts)}</td>
              <td>${escapeHtml(formatSourceTitle(e.surface))}</td>
              <td>${escapeHtml(friendlyAuditEvent(e.event))}</td>
              <td><span class="pill">${escapeHtml(e.mode.replace(/_/g, ' '))}</span></td>
              <td>${formatCount(e.item_ids?.length ?? 0)} item(s)${
                typeof e.chars === 'number' ? ` · ${formatCount(e.chars)} chars` : ''
              }</td>
            </tr>`,
          )
          .join('');

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('audit')}
    <p class="pintro">Local record of Confidential items shared with AI apps.</p>
    <table class="dtable">
      <thead><tr><th>Time</th><th>App</th><th>Event</th><th>Mode</th><th>Scope</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
}

function personInitials(label: string): string {
  const cleaned = label
    .replace(/<[^>]+>/g, '')
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .trim();
  if (!cleaned) return '?';
  const words = cleaned.split(/\s+/).filter(Boolean);
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[words.length - 1]![0]!).toUpperCase();
}

function avatarBucket(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) {
    h = (h * 31 + seed.charCodeAt(i)) >>> 0; // number-ok: standard 31-multiplier string hash
  }
  return h % AVATAR_PALETTE_SIZE;
}

function renderPersonPrivacySelect(
  personId: string,
  label: string,
  currentRule?: OwnerRule,
): string {
  const currentVal =
    currentRule && currentRule.tier !== null ? String(currentRule.tier) : 'default';
  const ruleIdAttr = currentRule ? ` data-rule-id="${escapeHtml(currentRule.id)}"` : '';
  const opts = [
    ['default', 'Auto'],
    [String(LEVEL_PRIVATE), 'Internal'],
    [String(LEVEL_SECURE), 'Confidential'],
    [String(LEVEL_SECRET), 'Secret'],
  ]
    .map(
      ([val, text]) =>
        `<option value="${val}"${val === currentVal ? ' selected' : ''}>${text}</option>`,
    )
    .join('');

  return `<select class="compact-select" aria-label="Privacy choice for ${escapeHtml(label)}" data-privacy-select
    data-target-kind="person"
    data-target-id="${escapeHtml(personId)}"${ruleIdAttr}>${opts}</select>`;
}

export function renderPrivacyPeopleTab(input: {
  readonly people: readonly PersonListEntry[];
  readonly rules: readonly OwnerRule[];
}): string {
  const personRules = new Map<string, OwnerRule>();
  for (const r of input.rules) {
    if (r.target_kind === 'person') personRules.set(r.target_id, r);
  }

  const rows =
    input.people.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No linked people found yet.</div></div></div>'
      : input.people
          .map((p) => {
            const rule = personRules.get(p.person_id);
            const initials = personInitials(p.display_name);
            const bucketClass = `av${avatarBucket(p.display_name)}`;
            const itemsHref = `/privacy?tab=items&amp;person=${encodeURIComponent(p.person_id)}&amp;person_label=${encodeURIComponent(p.display_name)}`;

            const sourceTags = p.sources
              .map((s) => `<span class="idtag">${escapeHtml(formatSourceTitle(s))}</span>`)
              .join('');

            const uniqueHandles = [
              ...new Set(
                p.identities
                  .map((id) => id.value.trim())
                  .filter((v) => v && v.toLowerCase() !== p.display_name.toLowerCase()),
              ),
            ];
            const shownHandles = uniqueHandles.slice(0, MAX_VISIBLE_HANDLES);
            const extraHandles = uniqueHandles.length - shownHandles.length;
            const handleSummary =
              shownHandles.length > 0
                ? `${shownHandles.join(', ')}${extraHandles > 0 ? ` +${extraHandles} more` : ''}`
                : '';

            const filterHaystack = [
              p.display_name,
              ...p.sources.map((s) => formatSourceTitle(s)),
              ...uniqueHandles,
            ]
              .join(' ')
              .toLowerCase();

            const renameId = `rename-person-${p.person_id}`;
            const mergeId = `merge-person-${p.person_id}`;
            const mergeOptions = input.people
              .filter((other) => other.person_id !== p.person_id)
              .map(
                (other) =>
                  `<option value="${escapeHtml(other.person_id)}">${escapeHtml(other.display_name)}${other.is_owner ? ' (You)' : ''} (${formatCount(other.item_count)})</option>`,
              )
              .join('');

            return `<div class="srow nodot" data-filter-row data-filter-text="${escapeHtml(filterHaystack)}">
              <div class="smain">
                <div class="prow-id">
                  <span class="avatar ${bucketClass}" aria-hidden="true">${escapeHtml(initials)}</span>
                  <div class="prow-meta">
                    <div class="prow-name">
                      <a class="rowlink" href="${itemsHref}">${escapeHtml(p.display_name)}</a>
                      ${p.is_owner ? '<span class="pill">You</span>' : ''}
                      ${rule && rule.tier !== null ? `<span class="${tierPillClass(rule.tier)}">${tierName(rule.tier)}</span>` : ''}
                    </div>
                    <div class="idline">
                      <span>${formatCount(p.item_count)} items</span>
                      ${sourceTags}
                      ${handleSummary ? `<span>${escapeHtml(handleSummary)}</span>` : ''}
                    </div>
                  </div>
                </div>
              </div>
              <div class="sact">
                ${renderPersonPrivacySelect(p.person_id, p.display_name, rule)}
                <details class="rowmenu">
                  <summary class="btn sm" aria-label="Actions for ${escapeHtml(p.display_name)}">⋯</summary>
                  <div class="rowmenu-pop">
                    <a class="btn sm" href="${itemsHref}">View items</a>
                    <button class="btn sm" type="button" data-toggle-drawer="${escapeHtml(renameId)}">Rename</button>
                    ${
                      mergeOptions
                        ? `<button class="btn sm" type="button" data-toggle-drawer="${escapeHtml(mergeId)}">Merge with&hellip;</button>`
                        : ''
                    }
                  </div>
                </details>
                <span class="actmsg" role="status"></span>
              </div>
              <div class="inline-drawer" id="${escapeHtml(renameId)}" hidden>
                <form class="rowform" data-rename-person-form data-person-id="${escapeHtml(p.person_id)}">
                  <input type="text" name="display_name" required value="${escapeHtml(p.display_name)}" placeholder="Display name" style="flex:1 1 200px" autocomplete="off">
                  <button class="btn primary sm" type="submit">Save name</button>
                  <button class="btn sm" type="button" data-close-drawer="${escapeHtml(renameId)}">Cancel</button>
                  <span class="actmsg" role="status"></span>
                </form>
              </div>
              ${
                mergeOptions
                  ? `<div class="inline-drawer" id="${escapeHtml(mergeId)}" hidden>
                      <form class="rowform" data-merge-person-form data-person-id="${escapeHtml(p.person_id)}">
                        <label class="pnote" style="margin:0">Merge <b>${escapeHtml(p.display_name)}</b> with:</label>
                        <select name="other_person_id" required style="flex:1 1 180px">${mergeOptions}</select>
                        <input type="text" name="display_name" placeholder="Keep name (optional)" style="flex:1 1 160px" autocomplete="off">
                        <button class="btn primary sm" type="submit">Merge</button>
                        <button class="btn sm" type="button" data-close-drawer="${escapeHtml(mergeId)}">Cancel</button>
                        <span class="actmsg" role="status"></span>
                      </form>
                    </div>`
                  : ''
              }
            </div>`;
          })
          .join('');

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('people')}
    <p class="pintro">People recognized across your sources. Rename, merge duplicates, or set per-person privacy defaults.</p>
    <div class="psearch">
      <input type="search" placeholder="Filter people by name, source, or handle…" aria-label="Filter people" data-filter-input="people" autocomplete="off">
      <span class="pnote" style="margin:0" data-filter-count="people">Showing ${formatCount(input.people.length)} people</span>
    </div>
    <div class="srows" data-filter-list="people">${rows}</div>
  `;
}
