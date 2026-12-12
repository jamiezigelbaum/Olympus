// Advanced screen (/advanced):
// Houses all technical / diagnostic / power-user controls away from everyday pages:
// Models (read-only), Doctor checks, Today's spend, Limits (defaults collapsed under
// an "Advanced limits" toggle), Custom OAuth app credentials (BYO), and CLI ops.

import { escapeHtml, formatCount, formatUsd } from '../html.ts';
import type { DoctorCheck, StatusResponse } from '../types.ts';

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

export function renderAdvancedScreen(input: {
  readonly status: StatusResponse;
  readonly doctorChecks: readonly DoctorCheck[];
}): string {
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

  const spendHtml =
    input.status.spending.length === 0
      ? '<p class="pnote">No API spend recorded today.</p>'
      : `<table class="dtable">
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
        </table>`;

  const customLimits = input.status.limits.filter((l) => l.overridden);
  const defaultLimits = input.status.limits.filter((l) => !l.overridden);

  const renderLimitRows = (list: typeof input.status.limits) =>
    list
      .map(
        (l) => `<tr>
          <td><code>${escapeHtml(l.name)}</code></td>
          <td>${escapeHtml(String(l.value))}</td>
          <td>${escapeHtml(String(l.defaultValue))}</td>
        </tr>`,
      )
      .join('');

  const customLimitsSection =
    customLimits.length > 0
      ? `<table class="dtable">
          <thead><tr><th>Custom limit</th><th>Active</th><th>Default</th></tr></thead>
          <tbody>${renderLimitRows(customLimits)}</tbody>
        </table>`
      : '<p class="pnote">All limits are using their built-in defaults.</p>';

  const defaultLimitsToggle =
    defaultLimits.length > 0
      ? `<details class="sheet">
          <summary>Advanced limits (${formatCount(defaultLimits.length)} defaults)</summary>
          <div class="sheet-body">
            <table class="dtable" style="margin:4px 0 0">
              <thead><tr><th>Limit</th><th>Active</th><th>Default</th></tr></thead>
              <tbody>${renderLimitRows(defaultLimits)}</tbody>
            </table>
          </div>
        </details>`
      : '';

  return `
    <h1 class="ptitle">Advanced</h1>
    <p class="pintro">System internals, model assignments, diagnostics, spending, limits, and custom OAuth apps.</p>

    <h2 class="sect" id="models">Models (read-only)</h2>
    <p class="pnote">Managed via <code>models.yaml</code> or by asking your agent.</p>
    <table class="dtable">
      <thead><tr><th>Job</th><th>Active model</th><th>Trust</th><th>Why</th></tr></thead>
      <tbody>${modelRows}</tbody>
    </table>

    <h2 class="sect" id="doctor">System health</h2>
    <div class="srows">${doctorRows || '<div class="srow nodot"><div class="smain"><div class="sline">No doctor checks returned.</div></div></div>'}</div>

    <h2 class="sect" id="spend">Today&rsquo;s sorting &amp; API spend</h2>
    ${spendHtml}

    <h2 class="sect" id="limits">Limits</h2>
    ${customLimitsSection}
    ${defaultLimitsToggle}

    <h2 class="sect" id="oauth">Custom OAuth app credentials</h2>
    <details class="sheet">
      <summary>Store custom OAuth app credentials (BYO)</summary>
      <div class="sheet-body">
        <p class="pnote">Register your own OAuth client ID / secret for a connector before signing in.</p>
        <form class="rowform" data-oauth-secret-form>
          <input type="text" name="source" required placeholder="Source ID" autocomplete="off">
          <input type="text" name="client_id" required placeholder="OAuth Client ID" autocomplete="off">
          <input type="password" name="client_secret" placeholder="OAuth Client Secret (optional)" autocomplete="new-password">
          <button class="btn sm" type="submit">Save credentials</button>
          <span class="actmsg" role="status"></span>
        </form>
      </div>
    </details>

    <h2 class="sect" id="ops">Backups &amp; remote access</h2>
    <div class="panel">
      <div class="pnote" style="margin:0 0 6px">Encrypted backups &amp; exports run from the CLI: <code>olympus backup</code> and <code>olympus export-all</code>.</div>
      <div class="pnote" style="margin:0">Remote server access over SSH loopback tunnel: <code>ssh -N -L 18760:127.0.0.1:18760 &lt;server&gt;</code></div>
    </div>
  `;
}
