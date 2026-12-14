// Privacy > Activity (audit) and People tabs.

import {
  escapeHtml,
  formatCount,
  formatDateTime,
  formatSourceTitle,
  tierName,
  tierPillClass,
} from '../html.ts';
import type { DashboardAuditEntry, OwnerRule, PersonListEntry } from '../types.ts';
import { renderPrivacyNav, renderPrivacySelect } from './privacy-shared.ts';

const AVATAR_PALETTE_SIZE = 6; // number-ok: 6 avatar color buckets (.av0-.av5)
const MAX_VISIBLE_HANDLES = 2; // number-ok: compact inline handle preview per person row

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
                ${renderPrivacySelect({
                  targetKind: 'person',
                  targetId: p.person_id,
                  currentRule: rule,
                  ariaLabel: `Privacy choice for ${p.display_name}`,
                })}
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
