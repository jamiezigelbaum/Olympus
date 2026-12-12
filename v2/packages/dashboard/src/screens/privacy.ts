// Privacy screens (Plan 10 #3–#6):
// Sub-tabs: Rules | Your items | What AI apps received | People.

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
import {
  escapeHtml,
  formatCount,
  formatDateTime,
  formatSourceTitle,
  formatUsd,
  tierName,
  tierPillClass,
} from '../html.ts';
import type {
  DashboardAuditEntry,
  DashboardPolicySnapshot,
  ListResult,
  OwnerRule,
  RuleTargetInfo,
  StatusResponse,
} from '../types.ts';

export type PrivacySubTab = 'rules' | 'items' | 'audit' | 'people';
export type RuleFilterKind = 'all' | 'broad' | 'sources' | 'chats_folders' | 'people' | 'items';

const AVATAR_PALETTE_SIZE = 6; // number-ok: 6 avatar color buckets (.av0-.av5)
const MIN_BAR_PCT = 4; // number-ok: minimum visible activity bar percentage
const FULL_PCT = 100; // number-ok: percentage scale

function renderPrivacyNav(active: PrivacySubTab): string {
  const tabs: readonly [PrivacySubTab, string][] = [
    ['rules', 'Rules'],
    ['items', 'Your items'],
    ['audit', 'What AI apps received'],
    ['people', 'People'],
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
  subParts.push(`Set ${formatDateTime(r.created_at)}`);

  const viewBtn =
    r.target_kind === 'item' && info?.viewable
      ? `<a class="btn sm" href="/items/${encodeURIComponent(r.target_id)}/exact">View</a>`
      : r.target_kind === 'person'
        ? `<a class="btn sm" href="/privacy?tab=items&amp;person=${encodeURIComponent(r.target_id)}&amp;person_label=${encodeURIComponent(headline)}">Items</a>`
        : '';

  return `<div class="srow nodot">
    <div class="smain">
      <div class="stitle">
        <span class="${tierPillClass(r.tier ?? LEVEL_SECURE)}">${tierName(r.tier ?? LEVEL_SECURE)}</span>
        <span class="pill">${escapeHtml(kindLabel(r.target_kind))}</span>
        <span>${escapeHtml(headline)}</span>
      </div>
      <div class="sline">${escapeHtml(subParts.join(' · '))}</div>
    </div>
    <div class="sact">
      ${viewBtn}
      <button class="btn sm" type="button" data-manage-op='${escapeHtml(removeOp)}'>Remove</button>
      <span class="actmsg" role="status"></span>
    </div>
  </div>`;
}

export function renderPrivacyRulesTab(input: {
  readonly policy: DashboardPolicySnapshot;
  readonly broadRules: readonly OwnerRule[];
  readonly itemRules: readonly OwnerRule[];
  readonly targetInfo: Readonly<Record<string, RuleTargetInfo>>;
  readonly activeFilter: RuleFilterKind;
  readonly nextItemCursor: string | null;
  readonly status: StatusResponse;
}): string {
  const isSendIt = input.policy.secure_send_mode === 'send_it';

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
    { id: 'all', label: 'Overview' },
    { id: 'sources', label: 'Sources & accounts', count: formatCount(sourceAcctRules.length) },
    { id: 'chats_folders', label: 'Chats & folders', count: formatCount(chatFolderRules.length) },
    { id: 'people', label: 'People', count: formatCount(personRules.length) },
    {
      id: 'items',
      label: 'Individual items',
      count: `${formatCount(input.itemRules.length)}${input.nextItemCursor ? '+' : ''}`,
    },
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
    <a class="btn sm" href="/sources">Set source / chat rules</a>
  </div>`;

  let rulesBody = '';
  if (input.activeFilter === 'all') {
    const broadHtml =
      input.broadRules.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No source, folder, chat, or person rules yet. Every item is judged individually on its own content.</div></div></div>'
        : input.broadRules.map((r) => renderRuleRow(r, input.targetInfo)).join('');
    const itemHtml =
      input.itemRules.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No individual item overrides.</div></div></div>'
        : input.itemRules.map((r) => renderRuleRow(r, input.targetInfo)).join('');
    const nextHref = input.nextItemCursor
      ? `/privacy?tab=rules&amp;kind=items&amp;cursor=${encodeURIComponent(input.nextItemCursor)}`
      : null;

    rulesBody = `
      <h2 class="sect">Broad rules — sources, chats, folders &amp; people (${formatCount(input.broadRules.length)})</h2>
      <div class="srows">${broadHtml}</div>

      <h2 class="sect">Individual item overrides (${formatCount(input.itemRules.length)}${input.nextItemCursor ? '+' : ''})</h2>
      <p class="pnote">Overrides pinned to specific emails, files, messages, or notes. Click View to inspect an item or Remove to let Olympus judge it automatically.</p>
      <div class="srows">${itemHtml}</div>
      ${nextHref ? `<div class="pbuttons"><a class="btn sm" href="${nextHref}">More item overrides →</a></div>` : ''}
    `;
  } else if (input.activeFilter === 'items') {
    const itemHtml =
      input.itemRules.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No individual item overrides on this page.</div></div></div>'
        : input.itemRules.map((r) => renderRuleRow(r, input.targetInfo)).join('');
    const nextHref = input.nextItemCursor
      ? `/privacy?tab=rules&amp;kind=items&amp;cursor=${encodeURIComponent(input.nextItemCursor)}`
      : null;
    rulesBody = `
      <h2 class="sect">Individual item overrides</h2>
      <div class="srows">${itemHtml}</div>
      ${nextHref ? `<div class="pbuttons"><a class="btn sm" href="${nextHref}">Next page →</a></div>` : ''}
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

  const spendingHtml =
    input.status.spending.length > 0
      ? `<h2 class="sect">Today's sorting &amp; API spend</h2>
         <table class="dtable">
           <thead><tr><th>Bucket</th><th>Spent today</th><th>Daily cap</th><th>State</th></tr></thead>
           <tbody>
             ${input.status.spending
               .map(
                 (s) => `<tr>
                   <td>${escapeHtml(s.bucket)}</td>
                   <td>${formatUsd(s.spent_microusd)}</td>
                   <td>${s.cap_microusd !== null ? formatUsd(s.cap_microusd) : 'No cap'}</td>
                   <td><span class="pill${s.cap_reached ? ' warn' : ' good'}">${
                     s.cap_reached ? 'Cap reached' : 'Within cap'
                   }</span></td>
                 </tr>`,
               )
               .join('')}
           </tbody>
         </table>`
      : '';

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('rules')}

    <div class="panel">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
        <div>
          <div style="font-weight:600;font-size:var(--fs-row)">When an AI app asks for a Secure item</div>
          <p class="pnote" style="margin:4px 0 0">
            ${
              isSendIt
                ? 'Send it — your direct owner chats receive requested Secure items directly with a Secure marker.'
                : 'Ask me first — Olympus waits for your approval tap before sending any Secure item.'
            }
          </p>
        </div>
        <div class="pbuttons">
          <button class="btn${!isSendIt ? ' primary' : ''} sm" type="button" data-manage-op='${escapeHtml(
            JSON.stringify({ action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first' }),
          )}'>Ask me first</button>
          <button class="btn${isSendIt ? ' primary' : ''} sm" type="button" data-manage-op='${escapeHtml(
            JSON.stringify({ action: 'setup', op: 'set_policy', secure_send_mode: 'send_it' }),
          )}'>Send it</button>
          <span class="actmsg" role="status"></span>
        </div>
      </div>
    </div>

    <div class="panel">
      <div style="font-weight:600;font-size:var(--fs-row);margin-bottom:4px">Your privacy guidance</div>
      <p style="margin:0;color:var(--t2)">${escapeHtml(
        input.policy.policy_prompt.trim() ||
          'Default: every item is judged individually on its own content as Private, Secure, or Secret.',
      )}</p>
      <p class="pnote" style="margin:8px 0 0">To update your guidance in plain English, tell your agent.</p>
    </div>

    ${filterBar}
    ${rulesBody}
    ${spendingHtml}
  `;
}

export function renderPrivacyItemsTab(input: {
  readonly list: ListResult;
  readonly sources: readonly string[];
  readonly activeSource: string;
  readonly activeMediaKind: string;
  readonly activePerson?: string;
  readonly activePersonLabel?: string;
}): string {
  const items = input.list.items ?? [];
  const sourceOpts = [
    '<option value="">All sources</option>',
    ...input.sources.map(
      (s) =>
        `<option value="${escapeHtml(s)}"${s === input.activeSource ? ' selected' : ''}>${escapeHtml(formatSourceTitle(s))}</option>`,
    ),
  ].join('');
  const mediaKinds = ['text', 'email', 'document', 'image', 'audio', 'video', 'bookmark'];
  const mkOpts = [
    '<option value="">All types</option>',
    ...mediaKinds.map(
      (m) => `<option value="${m}"${m === input.activeMediaKind ? ' selected' : ''}>${m}</option>`,
    ),
  ].join('');

  const personChip = input.activePerson
    ? `<div class="filterbar" style="margin-top:0">
         <div class="chips">
           <span class="chip on">Person: ${escapeHtml(input.activePersonLabel || input.activePerson)}</span>
           <a class="chip" href="/privacy?tab=items&amp;source=${encodeURIComponent(input.activeSource)}&amp;media_kind=${encodeURIComponent(input.activeMediaKind)}">Clear person filter ✕</a>
         </div>
         <a class="btn sm" href="/privacy?tab=people">← Back to People</a>
       </div>`
    : '';

  const rows =
    items.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No items match this filter.</div></div></div>'
      : items
          .map(
            (it) => `<div class="srow nodot">
              <div class="smain">
                <div class="stitle">
                  <span class="${tierPillClass(it.secure ? LEVEL_SECURE : LEVEL_PRIVATE)}">${it.secure ? 'Secure' : 'Private'}</span>
                  <span>${escapeHtml(it.title || it.conversation_title || `Untitled ${it.media_kind}`)}</span>
                </div>
                <div class="sline">${escapeHtml(formatSourceTitle(it.source))} · ${escapeHtml(it.media_kind)} · ${formatDateTime(it.authored_at ?? it.saved_at)}</div>
              </div>
              <div class="sact">
                <a class="btn sm" href="/items/${encodeURIComponent(it.item_id)}/exact">View exact text</a>
              </div>
            </div>`,
          )
          .join('');

  const nextParams = new URLSearchParams({ tab: 'items' });
  if (input.activeSource) nextParams.set('source', input.activeSource);
  if (input.activeMediaKind) nextParams.set('media_kind', input.activeMediaKind);
  if (input.activePerson) nextParams.set('person', input.activePerson);
  if (input.activePersonLabel) nextParams.set('person_label', input.activePersonLabel);
  if (input.list.next_cursor) nextParams.set('cursor', input.list.next_cursor);
  const nextHref = input.list.next_cursor ? `/privacy?${nextParams.toString()}` : null;

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('items')}
    <p class="pintro">Inspect how Olympus labelled your items by metadata filter. Secret items never appear.</p>
    ${personChip}
    <form class="rowform" method="get" action="/privacy" style="margin-bottom:14px">
      <input type="hidden" name="tab" value="items">
      ${input.activePerson ? `<input type="hidden" name="person" value="${escapeHtml(input.activePerson)}">` : ''}
      ${input.activePersonLabel ? `<input type="hidden" name="person_label" value="${escapeHtml(input.activePersonLabel)}">` : ''}
      <select name="source" aria-label="Filter by source">${sourceOpts}</select>
      <select name="media_kind" aria-label="Filter by type">${mkOpts}</select>
      <button class="btn sm" type="submit">Filter</button>
    </form>
    <div class="srows">${rows}</div>
    ${nextHref ? `<div class="pbuttons"><a class="btn sm" href="${nextHref}">Next page →</a></div>` : ''}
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
      ? '<tr><td colspan="5" style="color:var(--t3)">No Secure disclosures logged yet.</td></tr>'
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
    <p class="pintro">Append-only local record of Secure reads, answers, and exports served by Olympus.</p>
    <table class="dtable">
      <thead><tr><th>Time</th><th>Surface</th><th>Event</th><th>Mode</th><th>Scope</th></tr></thead>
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
    ['default', 'Default (auto)'],
    [String(LEVEL_PRIVATE), 'Private'],
    [String(LEVEL_SECURE), 'Secure'],
    [String(LEVEL_SECRET), 'Secret'],
  ]
    .map(
      ([val, text]) =>
        `<option value="${val}"${val === currentVal ? ' selected' : ''}>${text}</option>`,
    )
    .join('');

  return `<select aria-label="Privacy choice for ${escapeHtml(label)}" data-privacy-select
    data-target-kind="person"
    data-target-id="${escapeHtml(personId)}"${ruleIdAttr}>${opts}</select>`;
}

export function renderPrivacyPeopleTab(input: {
  readonly list: ListResult;
  readonly rules: readonly OwnerRule[];
}): string {
  const buckets = input.list.counts ?? [];
  const personRules = new Map<string, OwnerRule>();
  for (const r of input.rules) {
    if (r.target_kind === 'person') personRules.set(r.target_id, r);
  }
  const maxCount = buckets.reduce((m, b) => Math.max(m, b.count), 1);

  const rows =
    buckets.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No linked people found yet.</div></div></div>'
      : buckets
          .map((b) => {
            const rule = personRules.get(b.key);
            const pct = Math.max(MIN_BAR_PCT, Math.round((b.count / maxCount) * FULL_PCT));
            const initials = personInitials(b.label);
            const bucketClass = `av${avatarBucket(b.label)}`;
            const itemsHref = `/privacy?tab=items&amp;person=${encodeURIComponent(b.key)}&amp;person_label=${encodeURIComponent(b.label)}`;
            return `<div class="srow nodot" data-filter-row data-filter-text="${escapeHtml(b.label.toLowerCase())}">
              <div class="smain">
                <div class="prow-id">
                  <span class="avatar ${bucketClass}" aria-hidden="true">${escapeHtml(initials)}</span>
                  <div class="prow-meta">
                    <div class="prow-name">
                      <span>${escapeHtml(b.label)}</span>
                      ${rule && rule.tier !== null ? `<span class="${tierPillClass(rule.tier)}">${tierName(rule.tier)}</span>` : ''}
                    </div>
                    <div class="prow-sub">
                      <span class="pbar" aria-hidden="true"><span style="width:${pct}%"></span></span>
                      <span>${formatCount(b.count)} indexed items</span>
                    </div>
                  </div>
                </div>
              </div>
              <div class="sact">
                <a class="btn sm" href="${itemsHref}">View items</a>
                ${renderPersonPrivacySelect(b.key, b.label, rule)}
                <span class="actmsg" role="status"></span>
              </div>
            </div>`;
          })
          .join('');

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('people')}
    <p class="pintro">People recognized across your sources. Browse any person's items or set a default privacy level for everything from or mentioning them. To merge duplicate identities (like separate email and chat profiles) or rename someone, ask your agent.</p>
    <div class="psearch">
      <input type="search" placeholder="Filter people by name…" aria-label="Filter people by name" data-filter-input="people" autocomplete="off">
      <span class="pnote" style="margin:0" data-filter-count="people">Showing top ${formatCount(buckets.length)} people by indexed activity</span>
    </div>
    <div class="srows" data-filter-list="people">${rows}</div>
  `;
}
