// Minimal Settings screen: everyday sign-in/security, updates, and agent link only.
// Technical diagnostics, models, limits, spend, and custom OAuth live in Advanced (/advanced).

import { escapeHtml, formatDateTime } from '../html.ts';
import type { PasskeySummary, SurfaceTokenSummary, UnlockStatusResponse } from '../types.ts';

export function renderSettingsScreen(input: {
  readonly engineVersion: string;
  readonly unlock: UnlockStatusResponse;
  readonly passkeys: readonly PasskeySummary[];
  readonly tokens?: readonly SurfaceTokenSummary[];
}): string {
  const passkeys = input.passkeys.length > 0 ? input.passkeys : input.unlock.passkeys;
  const activeTokens = (input.tokens ?? []).filter(
    (t) => t.revoked_at === null && t.surface !== 'dashboard',
  );

  const passkeyRows =
    passkeys.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No passkeys registered yet.</div></div></div>'
      : passkeys
          .map(
            (pk) => `<div class="srow nodot">
              <div class="smain">
                <div class="stitle"><span>${escapeHtml(pk.label)}</span></div>
                <div class="sline">Added ${formatDateTime(pk.created_at)}${
                  pk.last_used_at ? ` · Last used ${formatDateTime(pk.last_used_at)}` : ''
                }</div>
              </div>
            </div>`,
          )
          .join('');

  return `
    <h1 class="ptitle">Settings</h1>
    <p class="pintro">Passkeys, updates, and connecting your AI apps.</p>

    <h2 class="sect">Passkeys &amp; unlock</h2>
    <div class="srows">${passkeyRows}</div>
    <div class="panel" data-unlock-next="/settings">
      <div class="rowform">
        <input type="text" id="passkey-label" placeholder="Passkey label" value="Additional passkey" autocomplete="off">
        <button class="btn sm" type="button" data-passkey-action="register">Add passkey</button>
        <button class="btn sm danger" type="button" data-action="revoke-all">Sign out all browsers</button>
        <span class="actmsg" data-passkey-msg role="status"></span>
      </div>
    </div>

    <h2 class="sect">Updates</h2>
    <div class="panel">
      <div class="rowform" style="justify-content:space-between">
        <div>
          <div style="font-weight:600">Olympus v${escapeHtml(input.engineVersion)}</div>
          <div class="pnote" style="margin:2px 0 0" data-update-status>Running locally on this machine.</div>
        </div>
        <div class="rowform">
          <button class="btn sm" type="button" data-check-update-btn data-manage-op='${escapeHtml(
            JSON.stringify({ action: 'setup', op: 'check_update' }),
          )}'>Check for updates</button>
          <button class="btn sm primary" type="button" hidden data-update-now-btn data-confirm="Install the latest Olympus update now?" data-manage-op='${escapeHtml(
            JSON.stringify({ action: 'setup', op: 'update_now' }),
          )}'>Update now</button>
          <span class="actmsg" role="status"></span>
        </div>
      </div>
    </div>

    <h2 class="sect">Connected agents &amp; tokens</h2>
    <div class="srows">${
      activeTokens.length === 0
        ? '<div class="srow nodot"><div class="smain"><div class="sline">No active agent tokens yet.</div></div></div>'
        : activeTokens
            .map(
              (tok) => `<div class="srow nodot">
                <div class="smain">
                  <div class="stitle">
                    <span>${escapeHtml(tok.label)}</span>
                    <span class="pill" style="margin-left:6px">${escapeHtml(tok.surface)}</span>
                    ${tok.is_secure_model_agent ? '<span class="pill good" style="margin-left:4px">secure model</span>' : ''}
                  </div>
                  <div class="sline"><code>${escapeHtml(tok.id)}</code> · Added ${formatDateTime(tok.created_at)}</div>
                </div>
                <button class="btn sm danger" type="button" data-token-revoke="${escapeHtml(tok.id)}">Revoke</button>
              </div>`,
            )
            .join('')
    }</div>
    <div class="panel">
      <form class="rowform" data-token-create-form>
        <input type="text" name="label" required placeholder="Agent label (e.g. ai-claude)" autocomplete="off" style="flex:1 1 180px">
        <select name="surface" aria-label="Surface">
          <option value="mcp">MCP (local / another account)</option>
          <option value="openclaw">OpenClaw</option>
          <option value="relay">Relay</option>
        </select>
        <button class="btn sm primary" type="submit">Create token</button>
        <span class="actmsg" role="status"></span>
      </form>
      <div data-token-output style="margin-top:10px" hidden></div>
    </div>

    <h2 class="sect">AI apps &amp; links</h2>
    <div class="panel">
      <div class="rowform" style="justify-content:space-between">
        <div>
          <div style="font-weight:600">One-time dashboard link</div>
          <div class="pnote" style="margin:2px 0 0">Single-use 5-minute link for an already-unlocked browser.</div>
        </div>
        <button class="btn sm" type="button" data-manage-op='${escapeHtml(
          JSON.stringify({ action: 'setup', op: 'open_dashboard_link' }),
        )}'>Create link</button>
      </div>
      <div class="actmsg" data-link-output style="margin-top:8px" role="status"></div>
    </div>

    <details class="sheet">
      <summary>Set up with my agent</summary>
      <div class="sheet-body">
        <p class="pnote">Paste this into any connected agent to manage Olympus conversationally:</p>
        <pre class="verbatim">Use Olympus tools (olympus_list, olympus_read, olympus_search, olympus_answer, olympus_manage) to inspect status, connect sources, adjust privacy rules, or export original files.</pre>
      </div>
    </details>

    <div class="panel" style="margin-top:24px">
      <div class="rowform" style="justify-content:space-between">
        <div class="pnote" style="margin:0">Models, system health checks, spending, limits, backups, and custom OAuth apps live in Advanced.</div>
        <a class="btn sm" href="/advanced">Open Advanced &rarr;</a>
      </div>
    </div>
  `;
}
