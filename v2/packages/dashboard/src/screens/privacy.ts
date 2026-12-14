// Minimal Privacy screens (Plan 10 #3–#6):
// Sub-tabs: Rules | Your items | People | Activity.
// Tier display names: Internal (0), Confidential (10), Secret (30).

import { LEVEL_SECURE } from '@olympus/memory-core';
import { escapeHtml, formatCount, formatSourceTitle, tierName, tierPillClass } from '../html.ts';
import type { DashboardPolicySnapshot, OwnerRule, RuleTargetInfo } from '../types.ts';
import { renderPrivacyNav, type PrivacySubTab } from './privacy-shared.ts';

export type { PrivacySubTab } from './privacy-shared.ts';
export { renderPrivacyItemsTab, type PrivacyItemRow } from './privacy-items.ts';
export { renderPrivacyAuditTab, renderPrivacyPeopleTab } from './privacy-people-audit.ts';

export type RuleFilterKind = 'all' | 'broad' | 'sources' | 'chats_folders' | 'people' | 'items';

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
            'Default: every item is judged individually on its own content as Internal, Confidential, or Secret. Automatic labels can be wrong.',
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
