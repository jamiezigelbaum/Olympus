// Settings screen (Plan 10 #7):
// Agents & access, read-only 6-job Models table, Limits, Doctor checks, and Passkeys/Unlock.

import { escapeHtml, formatDateTime } from '../html.ts';
import type {
  DoctorCheck,
  PasskeySummary,
  StatusResponse,
  UnlockStatusResponse,
} from '../types.ts';

function doctorCheckTitle(name: string): string {
  const map: Readonly<Record<string, string>> = {
    engine: 'Engine',
    store: 'Store',
    surface_tokens: 'Surface tokens',
    passkeys: 'Passkeys',
    limits: 'Limits',
    os_shell_isolation: 'OS shell isolation',
    journal_clear: 'Secret journal cleanup',
  };
  return map[name] ?? name.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
}

function modelTrustClass(trustKind: string | undefined, hasActive: boolean): string {
  if (!hasActive) return 'pill warn';
  if (trustKind === 'local' || trustKind === 'sealed_hardware') return 'pill good';
  return 'pill';
}

export function renderSettingsScreen(input: {
  readonly status: StatusResponse;
  readonly unlock: UnlockStatusResponse;
  readonly doctorChecks: readonly DoctorCheck[];
  readonly passkeys: readonly PasskeySummary[];
}): string {
  const passkeys = input.passkeys.length > 0 ? input.passkeys : input.unlock.passkeys;

  const modelRows = input.status.models
    .map(
      (m) => `<tr>
        <td class="nowrap"><b>${escapeHtml(m.job)}</b></td>
        <td><code>${escapeHtml(m.active?.short_name ?? 'None')}</code></td>
        <td class="nowrap"><span class="${modelTrustClass(m.active?.trust_kind, Boolean(m.active))}">${escapeHtml(m.active?.trust_label ?? 'Not configured')}</span></td>
        <td style="color:var(--t2)">${escapeHtml(m.reason || 'Configured in models.yaml')}</td>
      </tr>`,
    )
    .join('');

  const passkeyRows =
    passkeys.length === 0
      ? '<div class="srow nodot"><div class="smain"><div class="sline">No passkeys registered yet.</div></div></div>'
      : passkeys
          .map(
            (pk) => `<div class="srow nodot">
              <div class="smain">
                <div class="stitle"><span>${escapeHtml(pk.label)}</span><span class="pill">${escapeHtml(pk.rp_id)}</span></div>
                <div class="sline">Added ${formatDateTime(pk.created_at)}${
                  pk.last_used_at ? ` · Last used ${formatDateTime(pk.last_used_at)}` : ''
                }</div>
              </div>
            </div>`,
          )
          .join('');

  const doctorRows = input.doctorChecks
    .map((chk) => {
      const dot = chk.status === 'ok' ? 'on' : chk.status === 'warn' ? 'attn' : 'bad';
      return `<div class="srow">
        <div class="smain">
          <div class="stitle"><span class="dot ${dot}" aria-hidden="true"></span><span>${escapeHtml(doctorCheckTitle(chk.name))}</span></div>
          <div class="sline">${escapeHtml(chk.message)}</div>
        </div>
      </div>`;
    })
    .join('');

  const modifiedLimits = input.status.limits.filter((l) => l.overridden);
  const limitsRows = (modifiedLimits.length > 0 ? modifiedLimits : input.status.limits.slice(0, 12))
    .map(
      (l) => `<tr>
        <td><code>${escapeHtml(l.name)}</code></td>
        <td>${escapeHtml(String(l.value))}</td>
        <td>${escapeHtml(String(l.defaultValue))}</td>
        <td>${l.overridden ? '<span class="pill warn">Custom</span>' : '<span class="pill">Default</span>'}</td>
      </tr>`,
    )
    .join('');

  return `
    <h1 class="ptitle">Settings</h1>
    <p class="pintro">Engine v${escapeHtml(input.status.engine_version)} · Running locally on loopback.</p>

    <h2 class="sect">Agents &amp; access</h2>
    <div class="panel">
      <div class="rowform" style="justify-content:space-between">
        <div>
          <div style="font-weight:600">One-time dashboard link</div>
          <div class="pnote" style="margin:2px 0 0">Creates a 5-minute single-use link that opens this dashboard on an already-unlocked browser.</div>
        </div>
        <button class="btn sm" type="button" data-manage-op='${escapeHtml(
          JSON.stringify({ action: 'setup', op: 'open_dashboard_link' }),
        )}'>Create one-time link</button>
      </div>
      <div class="actmsg" data-link-output style="margin-top:8px" role="status"></div>
    </div>

    <details class="sheet">
      <summary>Set up with my agent</summary>
      <div class="sheet-body">
        <p class="pnote">Paste this into any connected agent (OpenClaw, Claude Code, or local CLI) to manage Olympus conversationally:</p>
        <pre class="verbatim">Use Olympus tools (olympus_list, olympus_read, olympus_search, olympus_answer, olympus_manage) to inspect status, connect sources, adjust privacy rules, or export original files.</pre>
      </div>
    </details>

    <h2 class="sect" id="models">Models (read-only)</h2>
    <p class="pnote">Managed via <code>models.yaml</code> or by asking your agent. No model picker is shown here.</p>
    <table class="dtable">
      <thead><tr><th>Job</th><th>Active model</th><th>Trust</th><th>Why</th></tr></thead>
      <tbody>${modelRows}</tbody>
    </table>

    <h2 class="sect">Passkeys &amp; unlock</h2>
    <div class="srows">${passkeyRows}</div>
    <div class="panel" data-unlock-next="/settings">
      <div class="rowform">
        <input type="text" id="passkey-label" placeholder="New passkey label" value="Additional passkey" autocomplete="off">
        <button class="btn sm" type="button" data-passkey-action="register">Add passkey for this host</button>
        <button class="btn sm danger" type="button" data-action="revoke-all">Sign out all browsers</button>
        <span class="actmsg" data-passkey-msg role="status"></span>
      </div>
    </div>

    <h2 class="sect">Updates, backup &amp; server access</h2>
    <div class="panel">
      <div class="rowform" style="justify-content:space-between">
        <div>
          <div style="font-weight:600">Olympus version</div>
          <div class="pnote" style="margin:2px 0 0">Running Olympus v${escapeHtml(input.status.engine_version)}. Check to see if a newer release is published.</div>
        </div>
        <div class="rowform">
          <button class="btn sm" type="button" data-manage-op='${escapeHtml(
            JSON.stringify({ action: 'setup', op: 'check_update' }),
          )}'>Check for updates</button>
          <button class="btn sm primary" type="button" hidden data-update-now-btn data-confirm="Install the latest Olympus update now?" data-manage-op='${escapeHtml(
            JSON.stringify({ action: 'setup', op: 'update_now' }),
          )}'>Update now</button>
          <span class="actmsg" role="status"></span>
        </div>
      </div>
      <div class="pnote" style="margin-top:10px">Encrypted backups &amp; exports run from the CLI (<code>olympus backup</code>, <code>olympus export-all</code>). Backups taken before a Secret purge are not reached by later purges.</div>
      <div class="pnote" style="margin-top:6px">Running on a server? Open this dashboard over an SSH loopback tunnel: <code>ssh -N -L 18760:127.0.0.1:18760 &lt;server&gt;</code></div>
    </div>

    <h2 class="sect">Doctor checks</h2>
    <div class="srows">${doctorRows || '<div class="srow nodot"><div class="smain"><div class="sline">No doctor checks returned.</div></div></div>'}</div>

    <h2 class="sect">Limits (${modifiedLimits.length > 0 ? `${modifiedLimits.length} custom` : 'defaults'})</h2>
    <table class="dtable">
      <thead><tr><th>Limit</th><th>Active</th><th>Default</th><th>Source</th></tr></thead>
      <tbody>${limitsRows}</tbody>
    </table>
  `;
}
