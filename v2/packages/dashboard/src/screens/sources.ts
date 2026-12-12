// Sources screen & non-regressing Pickers with per-row privacy choice (Plan 10 #2, R29, R39).

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
import {
  escapeHtml,
  formatCount,
  formatRelativeTime,
  formatSourceTitle,
  tierName,
} from '../html.ts';
import type { ListResult, OwnerRule, StatusResponse, StatusSourceEntry } from '../types.ts';

function statusDotClass(s: StatusSourceEntry): string {
  if (s.status === 'active') return 'on';
  if (s.status === 'paused') return 'off';
  if (s.status === 'auth_error' || s.status === 'error') return 'bad';
  return 'attn';
}

function statusWord(s: StatusSourceEntry): string {
  if (s.status === 'active') return 'Connected';
  if (s.status === 'paused') return 'Paused';
  if (s.status === 'auth_error') return 'Needs sign-in';
  if (s.status === 'rate_limited') return 'Rate limited';
  if (s.status === 'stale') return 'Stale';
  return 'Error';
}

function renderPrivacySelect(input: {
  readonly targetKind: 'account' | 'conversation' | 'folder';
  readonly targetId: string;
  readonly currentRule?: OwnerRule;
  readonly label: string;
}): string {
  const currentVal =
    input.currentRule && input.currentRule.tier !== null
      ? String(input.currentRule.tier)
      : 'default';
  const ruleIdAttr = input.currentRule ? ` data-rule-id="${escapeHtml(input.currentRule.id)}"` : '';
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

  return `<select aria-label="${escapeHtml(input.label)}" data-privacy-select
    data-target-kind="${escapeHtml(input.targetKind)}"
    data-target-id="${escapeHtml(input.targetId)}"${ruleIdAttr}>${opts}</select>`;
}

export function renderSourcesScreen(input: {
  readonly status: StatusResponse;
  readonly rules: readonly OwnerRule[];
  readonly nowMs: number;
}): string {
  const accountRules = new Map<string, OwnerRule>();
  for (const r of input.rules) {
    if (r.target_kind === 'account') accountRules.set(r.target_id, r);
  }

  const rows = input.status.sources
    .map((src) => {
      const rule = accountRules.get(src.account_id);
      const pending = src.pending_extract + src.pending_judge;
      const metaParts = [
        statusWord(src),
        `${formatCount(src.item_count)} items`,
        `Last synced ${formatRelativeTime(src.last_success_at, input.nowMs)}`,
      ];
      if (pending > 0) metaParts.push(`${formatCount(pending)} sorting`);
      if (src.parked_failures > 0) metaParts.push(`${formatCount(src.parked_failures)} skipped`);
      if (rule && rule.tier !== null) metaParts.push(`Rule: ${tierName(rule.tier)}`);

      const syncPayload = JSON.stringify({
        action: 'setup',
        op: 'sync_now',
        account_id: src.account_id,
      });
      const disconnectPayload = JSON.stringify({
        action: 'setup',
        op: 'disconnect_source',
        account_id: src.account_id,
      });
      const deletePayload = JSON.stringify({
        action: 'setup',
        op: 'delete_source',
        source: src.source,
        account_id: src.account_id,
      });
      const reconnectBtn =
        src.status === 'auth_error' || src.status === 'needs_owner'
          ? `<button class="btn primary sm" type="button" data-manage-op='${escapeHtml(
              JSON.stringify({
                action: 'setup',
                op: 'connect_source',
                source: src.source,
                account_id: src.account_id,
              }),
            )}'>Reconnect</button>`
          : '';

      return `<div class="srow">
        <div class="smain">
          <div class="stitle">
            <span class="dot ${statusDotClass(src)}" aria-hidden="true"></span>
            <span>${escapeHtml(formatSourceTitle(src.source))}</span>
            <span class="pill">${escapeHtml(src.display_name || src.part)}</span>
          </div>
          <div class="sline">${escapeHtml(metaParts.join(' · '))}</div>
        </div>
        <div class="sact">
          ${reconnectBtn}
          <button class="btn sm" type="button" data-manage-op='${escapeHtml(syncPayload)}'>Sync now</button>
          <a class="btn sm" href="/sources/${encodeURIComponent(src.account_id)}/picker">Choose chats / folders</a>
          ${renderPrivacySelect({
            targetKind: 'account',
            targetId: src.account_id,
            currentRule: rule,
            label: `Privacy choice for ${src.display_name || src.source}`,
          })}
          <details class="rowmenu">
            <summary class="btn sm" aria-label="More actions for ${escapeHtml(src.display_name || src.source)}">⋯</summary>
            <div class="rowmenu-pop">
              <button class="btn sm danger" type="button" data-confirm="Disconnect this source?" data-manage-op='${escapeHtml(disconnectPayload)}'>Disconnect</button>
              <button class="btn sm danger" type="button" data-confirm="Delete all indexed data for this source? This cannot be undone." data-manage-op='${escapeHtml(deletePayload)}'>Delete indexed data</button>
            </div>
          </details>
          <span class="actmsg" role="status"></span>
        </div>
      </div>`;
    })
    .join('');

  return `
    <h1 class="ptitle">Sources</h1>
    <p class="pintro">Connected accounts, live sync state, per-source privacy choices, and chat/folder pickers.</p>
    <div class="srows">
      ${rows || '<div class="srow nodot"><div class="smain"><div class="sline">No sources connected yet.</div></div></div>'}
    </div>

    <details class="sheet">
      <summary>Add a source</summary>
      <div class="sheet-body">
        <p class="pnote">Start sign-in for a built-in connector, or store OAuth app credentials before signing in.</p>
        <form class="rowform" data-connect-source-form style="margin-bottom:12px">
          <input type="text" name="source" required placeholder="Source ID (e.g. email, files, notes)" autocomplete="off">
          <button class="btn primary sm" type="submit">Connect source</button>
          <span class="actmsg" role="status"></span>
        </form>
        <details class="sheet" style="margin:8px 0 0">
          <summary>Store custom OAuth app credentials (BYO)</summary>
          <div class="sheet-body">
            <form class="rowform" data-oauth-secret-form>
              <input type="text" name="source" required placeholder="Source ID" autocomplete="off">
              <input type="text" name="client_id" required placeholder="OAuth Client ID" autocomplete="off">
              <input type="password" name="client_secret" placeholder="OAuth Client Secret (optional)" autocomplete="new-password">
              <button class="btn sm" type="submit">Save credentials</button>
              <span class="actmsg" role="status"></span>
            </form>
          </div>
        </details>
      </div>
    </details>
  `;
}

export function renderSourcePickerScreen(input: {
  readonly account: StatusSourceEntry;
  readonly conversations: ListResult;
  readonly folders: ListResult;
  readonly rules: readonly OwnerRule[];
  readonly mode: 'conversations' | 'folders';
  readonly nowMs: number;
}): string {
  const convRules = new Map<string, OwnerRule>();
  const folderRules = new Map<string, OwnerRule>();
  for (const r of input.rules) {
    if (r.target_kind === 'conversation') convRules.set(r.target_id, r);
    if (r.target_kind === 'folder') folderRules.set(r.target_id, r);
  }

  const baseHref = `/sources/${encodeURIComponent(input.account.account_id)}/picker`;
  const hasConvs = (input.conversations.conversations?.length ?? 0) > 0;
  const hasFolders = (input.folders.folders?.length ?? 0) > 0;
  const activeMode =
    input.mode === 'folders' && !hasFolders && hasConvs
      ? 'conversations'
      : input.mode === 'conversations' && !hasConvs && hasFolders
        ? 'folders'
        : input.mode;

  const tabs = `<div class="subtabs">
    <a class="subtab${activeMode === 'conversations' ? ' on' : ''}" href="${baseHref}?view=conversations">Chats / threads (${formatCount(input.conversations.conversations?.length ?? 0)})</a>
    <a class="subtab${activeMode === 'folders' ? ' on' : ''}" href="${baseHref}?view=folders">Folders / labels (${formatCount(input.folders.folders?.length ?? 0)})</a>
  </div>`;

  let listHtml = '';
  let nextCursor: string | null | undefined;

  if (activeMode === 'conversations') {
    const convs = input.conversations.conversations ?? [];
    nextCursor = input.conversations.next_cursor;
    listHtml =
      convs.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No chats or threads indexed for this source.</div></div></div>'
        : convs
            .map((c) => {
              const rule = convRules.get(c.conversation_id);
              const filterText = `${c.title} ${c.kind}`.toLowerCase();
              return `<div class="srow nodot" data-picker-row="${escapeHtml(filterText)}">
                <div class="smain">
                  <div class="stitle">
                    <span>${escapeHtml(c.title || c.conversation_id)}</span>
                    <span class="pill">${escapeHtml(c.kind)}</span>
                  </div>
                  <div class="sline">${formatCount(c.item_count)} items · Last active ${formatRelativeTime(c.last_item_at, input.nowMs)}</div>
                </div>
                <div class="sact">
                  ${renderPrivacySelect({
                    targetKind: 'conversation',
                    targetId: c.conversation_id,
                    currentRule: rule,
                    label: `Privacy choice for ${c.title || c.conversation_id}`,
                  })}
                  <span class="actmsg" role="status"></span>
                </div>
              </div>`;
            })
            .join('');
  } else {
    const folders = input.folders.folders ?? [];
    nextCursor = input.folders.next_cursor;
    listHtml =
      folders.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No folders or labels indexed for this source.</div></div></div>'
        : folders
            .map((f) => {
              const rule = folderRules.get(f.folder_id);
              const label = f.path || f.name;
              const filterText = `${label} ${f.grouping_kind}`.toLowerCase();
              return `<div class="srow nodot" data-picker-row="${escapeHtml(filterText)}">
                <div class="smain">
                  <div class="stitle">
                    <span>${escapeHtml(label)}</span>
                    <span class="pill">${escapeHtml(f.grouping_kind)}</span>
                  </div>
                  <div class="sline">${formatCount(f.item_count)} items</div>
                </div>
                <div class="sact">
                  ${renderPrivacySelect({
                    targetKind: 'folder',
                    targetId: f.folder_id,
                    currentRule: rule,
                    label: `Privacy choice for ${label}`,
                  })}
                  <span class="actmsg" role="status"></span>
                </div>
              </div>`;
            })
            .join('');
  }

  const nextLink = nextCursor
    ? `<div class="pbuttons"><a class="btn sm" href="${baseHref}?view=${activeMode}&cursor=${encodeURIComponent(nextCursor)}">Next page</a></div>`
    : '';

  return `
    <p class="pnote"><a href="/sources">&larr; Back to Sources</a></p>
    <h1 class="ptitle">${escapeHtml(formatSourceTitle(input.account.source))} — ${escapeHtml(input.account.display_name || input.account.part)}</h1>
    <p class="pintro">Set per-row privacy choices for individual chats, threads, folders, or labels. Lowering a level requires a fresh touch.</p>
    ${tabs}
    <div class="rowform" style="margin-bottom:12px">
      <input type="text" data-picker-filter placeholder="Filter listed rows…" style="flex:1 1 240px" autocomplete="off">
    </div>
    <div class="srows">${listHtml}</div>
    ${nextLink}
  `;
}
