// Privacy screens (Plan 10 #3–#6):
// Sub-tabs: Rules | Your items | What AI apps received | People.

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
  StatusResponse,
} from '../types.ts';

export type PrivacySubTab = 'rules' | 'items' | 'audit' | 'people';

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

export function renderPrivacyRulesTab(input: {
  readonly policy: DashboardPolicySnapshot;
  readonly rules: readonly OwnerRule[];
  readonly status: StatusResponse;
}): string {
  const isSendIt = input.policy.secure_send_mode === 'send_it';
  const rulesHtml =
    input.rules.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No explicit owner rules yet. Every item is judged on its own content.</div></div></div>'
      : input.rules
          .map((r) => {
            const removeOp = JSON.stringify({
              action: 'privacy',
              op: 'remove_rule',
              rule_id: r.id,
            });
            return `<div class="srow nodot">
              <div class="smain">
                <div class="stitle">
                  <span class="${tierPillClass(r.tier ?? 10)}">${tierName(r.tier ?? 10)}</span>
                  <span>${escapeHtml(r.target_kind)}: ${escapeHtml(r.target_id)}</span>
                </div>
                <div class="sline">Set ${formatDateTime(r.created_at)}</div>
              </div>
              <div class="sact">
                <button class="btn sm" type="button" data-manage-op='${escapeHtml(removeOp)}'>Remove</button>
                <span class="actmsg" role="status"></span>
              </div>
            </div>`;
          })
          .join('');

  const spendingHtml =
    input.status.spending.length > 0
      ? `<h2 class="sect">Today's sorting & API spend</h2>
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

    <h2 class="sect">Active owner rules (${formatCount(input.rules.length)})</h2>
    <div class="srows">${rulesHtml}</div>
    ${spendingHtml}
  `;
}

export function renderPrivacyItemsTab(input: {
  readonly list: ListResult;
  readonly sources: readonly string[];
  readonly activeSource: string;
  readonly activeMediaKind: string;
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
      (m) =>
        `<option value="${m}"${m === input.activeMediaKind ? ' selected' : ''}>${m}</option>`,
    ),
  ].join('');

  const rows =
    items.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No items match this filter.</div></div></div>'
      : items
          .map(
            (it) => `<div class="srow nodot">
              <div class="smain">
                <div class="stitle">
                  <span class="${tierPillClass(it.secure ? 10 : 0)}">${it.secure ? 'Secure' : 'Private'}</span>
                  <span>${escapeHtml(it.title || it.conversation_title || it.item_id)}</span>
                </div>
                <div class="sline">${escapeHtml(formatSourceTitle(it.source))} · ${escapeHtml(it.media_kind)} · ${formatDateTime(it.authored_at ?? it.saved_at)}</div>
              </div>
              <div class="sact">
                <a class="btn sm" href="/items/${encodeURIComponent(it.item_id)}/exact">View exact text</a>
              </div>
            </div>`,
          )
          .join('');

  const nextHref = input.list.next_cursor
    ? `/privacy?tab=items&source=${encodeURIComponent(input.activeSource)}&media_kind=${encodeURIComponent(input.activeMediaKind)}&cursor=${encodeURIComponent(input.list.next_cursor)}`
    : null;

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('items')}
    <p class="pintro">Inspect how Olympus labelled your items by metadata filter (show-only; tell your agent to change an individual item's level). Secret items never appear.</p>
    <form class="rowform" method="get" action="/privacy" style="margin-bottom:14px">
      <input type="hidden" name="tab" value="items">
      <select name="source" aria-label="Filter by source">${sourceOpts}</select>
      <select name="media_kind" aria-label="Filter by type">${mkOpts}</select>
      <button class="btn sm" type="submit">Filter</button>
    </form>
    <div class="srows">${rows}</div>
    ${nextHref ? `<div class="pbuttons"><a class="btn sm" href="${nextHref}">Next page</a></div>` : ''}
  `;
}

export function renderPrivacyAuditTab(entries: readonly DashboardAuditEntry[]): string {
  const rows =
    entries.length === 0
      ? '<tr><td colspan="5" style="color:var(--t3)">No Secure disclosures logged yet.</td></tr>'
      : entries
          .map(
            (e) => `<tr>
              <td>${formatDateTime(e.ts)}</td>
              <td>${escapeHtml(e.surface)}</td>
              <td>${escapeHtml(e.event)}</td>
              <td><span class="pill">${escapeHtml(e.mode)}</span></td>
              <td>${formatCount(e.item_ids?.length ?? 0)} item(s)${
                typeof e.chars === 'number' ? ` · ${formatCount(e.chars)} bytes/chars` : ''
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

export function renderPrivacyPeopleTab(list: ListResult): string {
  const buckets = list.counts ?? [];
  const rows =
    buckets.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No linked people found yet.</div></div></div>'
      : buckets
          .map(
            (b) => `<div class="srow nodot">
              <div class="smain">
                <div class="stitle"><span>${escapeHtml(b.label)}</span></div>
                <div class="sline">${formatCount(b.count)} indexed items</div>
              </div>
            </div>`,
          )
          .join('');

  return `
    <h1 class="ptitle">Privacy</h1>
    ${renderPrivacyNav('people')}
    <p class="pintro">People recognized across your sources (show-only; ask your agent to merge, split, or rename people).</p>
    <div class="srows">${rows}</div>
  `;
}
