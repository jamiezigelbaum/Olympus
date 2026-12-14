// Minimal Sources screen & Pickers with per-row privacy choice, clickable connector picker,
// and inline account renaming (Plan 10 #2, R29, R39).

import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '@olympus/memory-core';
import {
  escapeHtml,
  formatAccountLabel,
  formatCount,
  formatRelativeTime,
  formatSourceTitle,
  tierName,
} from '../html.ts';
import type {
  ListResult,
  OwnerRule,
  StatusAvailableConnector,
  StatusResponse,
  StatusSourceEntry,
} from '../types.ts';

function statusDotClass(s: StatusSourceEntry): string {
  if (s.status === 'active') return s.pending_extract + s.pending_judge > 0 ? 'syncing' : 'on';
  if (s.status === 'paused') return 'off';
  if (s.status === 'auth_error' || s.status === 'error') return 'bad';
  return 'attn';
}

function statusNote(s: StatusSourceEntry): string | null {
  if (s.status === 'active') return null;
  if (s.status === 'paused') return 'Paused';
  if (s.status === 'auth_error') return 'Needs sign-in';
  if (s.status === 'rate_limited') return 'Rate limited';
  if (s.status === 'stale') return 'Stale';
  return 'Needs attention';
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

  return `<select class="compact-select" aria-label="${escapeHtml(input.label)}" data-privacy-select
    data-prev-val="${escapeHtml(currentVal)}"
    data-target-kind="${escapeHtml(input.targetKind)}"
    data-target-id="${escapeHtml(input.targetId)}"${ruleIdAttr}>${opts}</select>`;
}

function renderConnectorPicker(
  connectors: readonly StatusAvailableConnector[] | undefined,
): string {
  if (!connectors || connectors.length === 0) {
    return `<form class="rowform" data-connect-source-form style="margin-bottom:8px">
      <input type="text" name="source" required placeholder="Source ID" autocomplete="off">
      <button class="btn primary sm" type="submit">Connect</button>
      <span class="actmsg" role="status"></span>
    </form>`;
  }

  const interactive = connectors.filter(
    (c) =>
      c.auth_kind === 'oauth2' || c.auth_kind === 'custom_session' || c.auth_kind === 'api_key',
  );
  const localOrImport = connectors.filter(
    (c) =>
      c.auth_kind !== 'oauth2' && c.auth_kind !== 'custom_session' && c.auth_kind !== 'api_key',
  );

  const apiKeyDrawers: string[] = [];
  const cardsHtml = interactive
    .map((c) => {
      const badge = c.connected_count > 0 ? 'Add another' : 'Connect';
      if (c.auth_kind === 'api_key') {
        const drawerId = `apikey-connect-${c.source_id}`;
        const tokenLabel = c.auth_label || `${c.display_name} Access Token`;
        const helpHtml = c.auth_help_url
          ? `<a class="pnote" style="margin:0;color:var(--link)" href="${escapeHtml(c.auth_help_url)}" target="_blank" rel="noopener noreferrer">Get your token &rarr;</a>`
          : '';
        apiKeyDrawers.push(
          `<div class="inline-drawer" id="${escapeHtml(drawerId)}" hidden style="margin-top:10px">
            <form class="rowform" data-api-key-connect-form data-source-id="${escapeHtml(c.source_id)}">
              <input type="password" name="api_key" required placeholder="Paste ${escapeHtml(tokenLabel)}" style="flex:1 1 240px" autocomplete="off">
              <button class="btn primary sm" type="submit">Connect ${escapeHtml(c.display_name)}</button>
              <button class="btn sm" type="button" data-close-drawer="${escapeHtml(drawerId)}">Cancel</button>
              ${helpHtml}
              <span class="actmsg" role="status"></span>
            </form>
          </div>`,
        );
        return `<button class="ccard" type="button" data-toggle-drawer="${escapeHtml(drawerId)}">
          <span>${escapeHtml(c.display_name)}</span>
          <span class="ccard-meta">${escapeHtml(badge)}</span>
        </button>`;
      }
      const payload = JSON.stringify({
        action: 'setup',
        op: 'connect_source',
        source: c.source_id,
      });
      return `<button class="ccard" type="button" data-manage-op='${escapeHtml(payload)}'>
        <span>${escapeHtml(c.display_name)}</span>
        <span class="ccard-meta">${escapeHtml(badge)}</span>
      </button>`;
    })
    .join('');

  const localNames = localOrImport.map((c) => c.display_name).join(', ');
  const localNote = localNames
    ? `<p class="pnote" style="margin:10px 0 0">${escapeHtml(localNames)} can be added from your agent or the CLI. Need custom OAuth app credentials? See <a href="/advanced#oauth">Advanced</a>.</p>`
    : '<p class="pnote" style="margin:10px 0 0">Need custom OAuth app credentials? See <a href="/advanced#oauth">Advanced</a>.</p>';

  return `
    <div class="panel" style="margin:0;padding:12px 14px">
      <div class="cgrid">${cardsHtml}</div>
      ${apiKeyDrawers.join('')}
      <div class="actmsg" style="margin-top:8px" role="status"></div>
    </div>
    ${localNote}
  `;
}

export function renderSourcesScreen(input: {
  readonly status: StatusResponse;
  readonly rules: readonly OwnerRule[];
  readonly nowMs: number;
}): string {
  const accountRules = new Map<string, OwnerRule>();
  const sourceRules = new Map<string, OwnerRule>();
  for (const r of input.rules) {
    if (r.target_kind === 'account') accountRules.set(r.target_id, r);
    else if (r.target_kind === 'source') sourceRules.set(r.target_id, r);
  }

  const connectorById = new Map(
    (input.status.available_connectors ?? []).map((c) => [c.source_id, c]),
  );

  const rows = input.status.sources
    .map((src) => {
      const rule = accountRules.get(src.account_id) ?? sourceRules.get(src.source);
      const pending = src.pending_extract + src.pending_judge;
      const friendlyLabel = formatAccountLabel(src);
      const connectorMeta = connectorById.get(src.source);
      const sourceTitle = connectorMeta?.display_name ?? formatSourceTitle(src.source);
      const isNamedImport =
        connectorMeta?.auth_kind === 'none' &&
        src.last_success_at === null &&
        !friendlyLabel.startsWith('Imported ') &&
        friendlyLabel.toLowerCase() !== sourceTitle.toLowerCase();
      const primaryTitle = isNamedImport ? friendlyLabel : sourceTitle;
      const secondaryLabel = isNamedImport ? 'Archive import' : friendlyLabel;
      const showSublabel = secondaryLabel.toLowerCase() !== primaryTitle.toLowerCase();
      const titleText = primaryTitle;
      const metaParts: string[] = [];
      const problem = statusNote(src);
      if (problem) metaParts.push(problem);
      metaParts.push(`${formatCount(src.item_count)} items`);
      if (src.last_success_at !== null) {
        metaParts.push(`Synced ${formatRelativeTime(src.last_success_at, input.nowMs)}`);
      }
      if (pending > 0) metaParts.push(`${formatCount(pending)} sorting`);
      if (rule && rule.tier !== null) metaParts.push(tierName(rule.tier));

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
      const hasConvs = src.has_conversations !== false;
      const hasFolders = src.has_folders !== false;
      const showPicker =
        src.has_conversations === undefined && src.has_folders === undefined
          ? true
          : Boolean(src.has_conversations || src.has_folders);
      const pickerBase = `/sources/${encodeURIComponent(src.account_id)}/picker`;
      const pickerHref = !hasConvs && hasFolders ? `${pickerBase}?view=folders` : pickerBase;
      const pickerLabel =
        hasConvs && hasFolders ? 'Chats &amp; folders' : hasFolders ? 'Folders' : 'Chats';
      const drawerId = `rename-src-${src.account_id}`;
      const titleHtml = showPicker
        ? `<a class="rowlink" href="${pickerHref}">${escapeHtml(primaryTitle)}</a>`
        : `<span>${escapeHtml(primaryTitle)}</span>`;
      const pickerMenuItem = showPicker
        ? `<a class="btn sm" href="${pickerHref}">${pickerLabel}</a>`
        : '';

      return `<div class="srow">
        <div class="smain">
          <div class="stitle">
            <span class="dot ${statusDotClass(src)}" aria-hidden="true"></span>
            ${titleHtml}
            ${showSublabel ? `<span class="sublabel">${escapeHtml(secondaryLabel)}</span>` : ''}
          </div>
          <div class="sline">${escapeHtml(metaParts.join(' · '))}</div>
        </div>
        <div class="sact">
          ${reconnectBtn}
          ${renderPrivacySelect({
            targetKind: 'account',
            targetId: src.account_id,
            currentRule: rule,
            label: `Privacy choice for ${titleText} ${friendlyLabel}`,
          })}
          <details class="rowmenu">
            <summary class="btn sm" aria-label="Actions for ${escapeHtml(titleText)} ${escapeHtml(friendlyLabel)}">⋯</summary>
            <div class="rowmenu-pop">
              <button class="btn sm" type="button" data-manage-op='${escapeHtml(syncPayload)}'>Sync now</button>
              ${pickerMenuItem}
              <button class="btn sm" type="button" data-toggle-drawer="${escapeHtml(drawerId)}">Rename</button>
              <button class="btn sm danger" type="button" data-confirm="Disconnect this source?" data-manage-op='${escapeHtml(disconnectPayload)}'>Disconnect</button>
              <button class="btn sm danger" type="button" data-confirm="Delete all indexed data for this source? This cannot be undone." data-manage-op='${escapeHtml(deletePayload)}'>Delete indexed data</button>
            </div>
          </details>
          <span class="actmsg" role="status"></span>
        </div>
        <div class="inline-drawer" id="${escapeHtml(drawerId)}" hidden>
          <form class="rowform" data-rename-source-form data-account-id="${escapeHtml(src.account_id)}">
            <input type="text" name="display_name" required value="${escapeHtml(friendlyLabel)}" placeholder="Friendly name" style="flex:1 1 220px" autocomplete="off">
            <button class="btn primary sm" type="submit">Save name</button>
            <button class="btn sm" type="button" data-close-drawer="${escapeHtml(drawerId)}">Cancel</button>
            <span class="actmsg" role="status"></span>
          </form>
        </div>
      </div>`;
    })
    .join('');

  return `
    <h1 class="ptitle">Sources</h1>
    <p class="pintro">Connected accounts and per-source privacy defaults. Click any source to choose chats or folders.</p>
    <div class="srows">
      ${rows || '<div class="srow nodot"><div class="smain"><div class="sline">No sources connected yet.</div></div></div>'}
    </div>

    <details class="sheet">
      <summary>Add a source</summary>
      <div class="sheet-body">
        ${renderConnectorPicker(input.status.available_connectors)}
      </div>
    </details>
  `;
}

export function renderSourcePickerScreen(input: {
  readonly account: StatusSourceEntry;
  readonly sourceDisplayName?: string;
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

  const tabItems: string[] = [];
  if (hasConvs || !hasFolders) {
    tabItems.push(
      `<a class="subtab${activeMode === 'conversations' ? ' on' : ''}" href="${baseHref}?view=conversations">Chats (${formatCount(input.conversations.conversations?.length ?? 0)})</a>`,
    );
  }
  if (hasFolders || !hasConvs) {
    tabItems.push(
      `<a class="subtab${activeMode === 'folders' ? ' on' : ''}" href="${baseHref}?view=folders">Folders &amp; labels (${formatCount(input.folders.folders?.length ?? 0)})</a>`,
    );
  }
  const tabs = tabItems.length > 1 ? `<div class="subtabs">${tabItems.join('')}</div>` : '';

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
                  </div>
                  <div class="sline">${formatCount(c.item_count)} items · ${formatRelativeTime(c.last_item_at, input.nowMs)}</div>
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
              const curSync = f.sync_mode ?? 'inherit';
              const syncOpts = (
                [
                  ['inherit', 'Sync: Default'],
                  ['full', 'Sync: Full'],
                  ['names_only', 'Sync: Names only'],
                  ['skip', 'Sync: Skip'],
                ] as const
              )
                .map(
                  ([val, text]) =>
                    `<option value="${val}"${curSync === val ? ' selected' : ''}>${text}</option>`,
                )
                .join('');
              return `<div class="srow nodot" data-picker-row="${escapeHtml(filterText)}">
                <div class="smain">
                  <div class="stitle">
                    <span>${escapeHtml(label)}</span>
                  </div>
                  <div class="sline">${formatCount(f.item_count)} items</div>
                </div>
                <div class="sact">
                  <select class="sel sm" data-sync-mode-select data-folder-id="${escapeHtml(f.folder_id)}" aria-label="${escapeHtml(`Sync mode for ${label}`)}">${syncOpts}</select>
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
  const acctLabel = formatAccountLabel(input.account);

  const sourceHeading = input.sourceDisplayName ?? formatSourceTitle(input.account.source);
  return `
    <p class="pnote"><a href="/sources">&larr; Back to Sources</a></p>
    <h1 class="ptitle">${escapeHtml(sourceHeading)} <span class="sublabel">${escapeHtml(acctLabel)}</span></h1>
    <p class="pintro">Set privacy defaults for individual chats, threads, folders, or labels.</p>
    ${tabs}
    <div class="rowform" style="margin-bottom:12px">
      <input type="text" data-picker-filter placeholder="Filter…" style="flex:1 1 240px" autocomplete="off">
    </div>
    <div class="srows">${listHtml}</div>
    ${nextLink}
  `;
}
