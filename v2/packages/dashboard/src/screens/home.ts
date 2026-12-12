// Home screen (Plan 10 #1):
// One status line; "Needs you" (only owner-actionable items, 1 button each);
// "In progress" (visible only while indexing/sorting/downloading, with real rate & ETA).

import { escapeHtml, formatCount, formatDurationMs } from '../html.ts';
import type { NeedsYouItem, StatusInProgress, StatusResponse } from '../types.ts';

function renderNeedsYouAction(item: NeedsYouItem, status: StatusResponse): string {
  switch (item.kind) {
    case 'pending_approval':
      return `<a class="btn primary sm" href="/approvals/${encodeURIComponent(item.target_id)}">${escapeHtml(item.action_label)}</a>`;
    case 'reconnect_source': {
      const acct = status.sources.find(
        (s) =>
          s.source === item.target_id && (s.status === 'auth_error' || s.status === 'needs_owner'),
      );
      return `<button class="btn primary sm" type="button" data-manage-op='${escapeHtml(
        JSON.stringify({
          action: 'setup',
          op: 'connect_source',
          source: item.target_id,
          ...(acct ? { account_id: acct.account_id } : {}),
        }),
      )}'>${escapeHtml(item.action_label)}</button>`;
    }
    case 'spending_cap':
      return `<button class="btn primary sm" type="button" data-manage-op='${escapeHtml(
        JSON.stringify({ action: 'setup', op: 'continue_spending_cap', bucket: item.target_id }),
      )}'>${escapeHtml(item.action_label)}</button>`;
    case 'retry_model_download':
      return `<a class="btn primary sm" href="/advanced#models">${escapeHtml(item.action_label)}</a>`;
  }
}

function formatProgressMeta(inp: StatusInProgress): string {
  const parts: string[] = [];
  if (typeof inp.total_per_min === 'number' && inp.total_per_min > 0) {
    const rate =
      inp.total_per_min >= 10
        ? formatCount(Math.round(inp.total_per_min))
        : inp.total_per_min.toFixed(1);
    parts.push(`~${rate}/min`);
  }
  if (typeof inp.estimated_remaining_ms === 'number' && inp.estimated_remaining_ms > 0) {
    parts.push(formatDurationMs(inp.estimated_remaining_ms));
  }
  const lead = parts.length > 0 ? parts.join(' · ') : 'Warming up estimate';
  return `${lead} — your synced items are already searchable.`;
}

export function renderHomeScreen(status: StatusResponse): string {
  const needs = status.needs_you;
  const inp = status.in_progress;
  const activeWork = inp.extracting + inp.judging + inp.embedding + inp.downloading_models;
  const hasAttention = needs.length > 0;
  const dotClass = hasAttention ? 'attn' : activeWork > 0 ? 'run' : 'on';

  const needsSection =
    needs.length > 0
      ? `<h2 class="sect">Needs you</h2>
         <ul class="ohfix">
           ${needs
             .map(
               (item) => `<li>
                 <div class="ohmeta">
                   <b>${escapeHtml(item.title)}</b>
                   <span>${escapeHtml(item.detail)}</span>
                 </div>
                 <div class="pbuttons">
                   ${renderNeedsYouAction(item, status)}
                   <span class="actmsg" role="status"></span>
                 </div>
               </li>`,
             )
             .join('')}
         </ul>`
      : '';

  const progressParts: string[] = [];
  if (inp.extracting > 0) progressParts.push(`${formatCount(inp.extracting)} extracting`);
  if (inp.judging > 0) progressParts.push(`${formatCount(inp.judging)} sorting`);
  if (inp.embedding > 0) progressParts.push(`${formatCount(inp.embedding)} indexing`);
  if (inp.downloading_models > 0) {
    progressParts.push(`${formatCount(inp.downloading_models)} downloading`);
  }

  const inProgressSection =
    activeWork > 0
      ? `<h2 class="sect">In progress</h2>
         <div class="panel">
           <div class="stitle" style="display:flex;align-items:center;gap:9px;font-weight:600">
             <span class="dot run" aria-hidden="true"></span>
             <span>${escapeHtml(progressParts.join(' · '))}</span>
           </div>
           <p class="pnote" style="margin:6px 0 0 18px">${escapeHtml(formatProgressMeta(inp))}</p>
         </div>`
      : '';

  const calmNote =
    needs.length === 0 && activeWork === 0
      ? '<p class="pnote">Nothing needs your attention right now.</p>'
      : '';

  return `
    <div class="panel">
      <div style="display:flex;align-items:center;gap:10px;font-size:var(--fs-row);font-weight:600">
        <span class="dot ${dotClass}" aria-hidden="true"></span>
        <span>${escapeHtml(status.summary_line)}</span>
      </div>
    </div>
    ${needsSection}
    ${inProgressSection}
    ${calmNote}
  `;
}
