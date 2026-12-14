// Auxiliary screens behind unlock (Plan 10 #8, Plan 11.9, R18):
// - Approval page (/approvals/:approval_id): Approve / Decline with fresh-touch enforcement.
// - Exact-text page (/items/:item_id/exact and /items/:item_id): plain verbatim view + Download original.

import {
  escapeHtml,
  formatCount,
  formatDateTime,
  formatSourceTitle,
  tierName,
  tierPillClass,
} from '../html.ts';
import type { ApprovalRecord, ReadResult } from '../types.ts';

export function renderApprovalScreen(input: {
  readonly approval: ApprovalRecord | null;
  readonly freshTouch: boolean;
  readonly nowMs: number;
}): string {
  if (!input.approval) {
    return `
      <h1 class="ptitle">Approval not found</h1>
      <p class="pintro">This approval request does not exist or has already expired.</p>
      <p><a class="btn sm" href="/">Back to Home</a></p>
    `;
  }
  const ap = input.approval;
  const expired =
    ap.status === 'expired' || (ap.status === 'pending' && ap.expires_at <= input.nowMs);
  const statusLabel = expired ? 'expired' : ap.status;
  const pillCls =
    statusLabel === 'approved'
      ? 'pill good'
      : statusLabel === 'denied' || statusLabel === 'expired'
        ? 'pill bad'
        : 'pill warn';

  const freshNote =
    statusLabel === 'pending' && !input.freshTouch
      ? `<div class="panel warn" data-unlock-next="${escapeHtml(`/approvals/${ap.approval_id}`)}">
           <p style="margin:0 0 8px">A fresh touch is required to approve this request.</p>
           <div class="rowform">
             <button class="btn primary sm" type="button" data-passkey-action="fresh_touch">Confirm with passkey</button>
             <a class="btn sm" href="/unlock?fresh=1&amp;next=${encodeURIComponent(`/approvals/${ap.approval_id}`)}">Use unlock phrase</a>
             <span class="actmsg" data-passkey-msg role="status"></span>
           </div>
         </div>`
      : '';

  const buttons =
    statusLabel === 'pending'
      ? `<div class="pbuttons" style="margin-top:14px">
           <button class="btn primary" type="button" data-approval-id="${escapeHtml(ap.approval_id)}" data-approval-decision="approve"${
             !input.freshTouch ? ' disabled' : ''
           }>Approve</button>
           <button class="btn danger" type="button" data-approval-id="${escapeHtml(ap.approval_id)}" data-approval-decision="deny">Decline</button>
           <span class="actmsg" data-approval-msg role="status"></span>
         </div>`
      : `<p class="pnote" style="margin-top:12px">Decision recorded: <b>${escapeHtml(statusLabel)}</b>${
          ap.decided_at ? ` at ${formatDateTime(ap.decided_at)}` : ''
        }.</p>`;

  return `
    <p class="pnote"><a href="/">&larr; Back to Home</a></p>
    <h1 class="ptitle">Approval request</h1>
    ${freshNote}
    <div class="panel">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap">
        <span class="${pillCls}">${escapeHtml(statusLabel)}</span>
        <span class="pill">${escapeHtml(ap.kind)}</span>
        <span class="pnote" style="margin:0">Requested by <b>${escapeHtml(ap.caller_label)}</b></span>
      </div>
      <p style="font-size:var(--fs-row);margin:0 0 8px">${escapeHtml(ap.summary)}</p>
      <p class="pnote" style="margin:0">Created ${formatDateTime(ap.created_at)} · Expires ${formatDateTime(ap.expires_at)}</p>
      ${buttons}
    </div>
  `;
}

export function renderExactTextScreen(input: {
  readonly itemId: string;
  readonly result: ReadResult | null;
  readonly startChar?: number;
  readonly endChar?: number;
  readonly errorMessage?: string;
}): string {
  const item = input.result?.items?.[0];
  if (!item) {
    return `
      <p class="pnote"><a href="/privacy?tab=items">&larr; Back to Your items</a></p>
      <h1 class="ptitle">Item not found</h1>
      <p class="pintro">${escapeHtml(input.errorMessage ?? 'This item does not exist or cannot be viewed.')}</p>
    `;
  }

  const rangeLabel =
    input.startChar !== undefined && input.endChar !== undefined
      ? `Characters ${formatCount(item.start_char)}–${formatCount(item.end_char)} of ${formatCount(item.total_chars)}`
      : `${formatCount(item.total_chars)} characters`;

  const bodyHtml =
    item.text !== null
      ? `<pre class="verbatim">${escapeHtml(item.text)}</pre>`
      : `<div class="panel warn">Text unavailable (${escapeHtml(item.omitted_reason ?? 'empty')}).</div>`;

  const fullLink =
    input.startChar !== undefined
      ? `<a class="btn sm" href="/items/${encodeURIComponent(item.item_id)}/exact">View full text</a>`
      : '';

  return `
    <p class="pnote"><a href="/privacy?tab=items">&larr; Back to Your items</a></p>
    <h1 class="ptitle">${escapeHtml(item.title || item.item_id)}</h1>
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:0 0 14px">
      <span class="${tierPillClass(item.secure ? 10 : 0)}">${tierName(item.secure ? 10 : 0)}</span>
      <span class="pill">${escapeHtml(formatSourceTitle(item.source))}</span>
      <span class="pill">${escapeHtml(item.media_kind)}</span>
      <span class="pnote" style="margin:0">${formatDateTime(item.authored_at ?? item.saved_at)} · ${escapeHtml(rangeLabel)}</span>
    </div>
    <div class="pbuttons" style="margin-bottom:14px">
      ${fullLink}
      <button class="btn sm" type="button" data-download-original="${escapeHtml(item.item_id)}">Download original</button>
      <span class="actmsg" data-download-msg role="status"></span>
    </div>
    ${bodyHtml}
  `;
}
