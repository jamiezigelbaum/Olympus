// OS service files (systemd user unit, launchd agent) and Milestone 1 engine doctor
// (Plan 11.8, 11.11, R17, R27, freeze review F, Wall 3, Amendment 16).

import { access } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { LimitName, ResolvedLimits, SurfaceTokenRecord } from '@olympus/memory-core';
import {
  ENGINE_DEFAULT_HOST,
  ENV_DASHBOARD_BASE_URL,
  ENV_DATA_DIR,
  ENV_PORT,
} from '../install-defaults.ts';
import type { DoctorCheck, PasskeySummary } from './api-types.ts';
import type { BackgroundStartPart } from './deps.ts';

export interface ServiceFileOptions {
  readonly execPath: string;
  readonly args?: readonly string[];
  readonly dataDir: string;
  readonly port: number;
  readonly dashboardBaseUrl?: string;
  readonly logDir?: string;
}

const escXml = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderSystemdUserUnit(opts: ServiceFileOptions): string {
  const cmd = [opts.execPath, ...(opts.args ?? [])].join(' ');
  return [
    '[Unit]',
    'Description=Olympus Memory Engine',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${cmd}`,
    `Environment="${ENV_DATA_DIR}=${opts.dataDir}"`,
    `Environment="${ENV_PORT}=${opts.port}"`,
    ...(opts.dashboardBaseUrl
      ? [`Environment="${ENV_DASHBOARD_BASE_URL}=${opts.dashboardBaseUrl}"`]
      : []),
    'Restart=always',
    'UMask=0077',
    'NoNewPrivileges=yes',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export function renderRelaySystemdUserUnit(
  opts: ServiceFileOptions & { readonly relayUrl?: string },
): string {
  const cmd = [opts.execPath, ...(opts.args ?? [])].join(' ');
  return [
    '[Unit]',
    'Description=Olympus Remote MCP Relay Bridge',
    'After=network-online.target olympus-v2.service',
    'Wants=olympus-v2.service',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${cmd}`,
    `Environment="${ENV_DATA_DIR}=${opts.dataDir}"`,
    `Environment="${ENV_PORT}=${opts.port}"`,
    ...(opts.relayUrl ? [`Environment="OLYMPUS_RELAY_URL=${opts.relayUrl}"`] : []),
    'Restart=always',
    'RestartSec=5',
    'UMask=0077',
    'NoNewPrivileges=yes',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

export interface SystemdSystemUnitOptions extends ServiceFileOptions {
  readonly user?: string;
  readonly group?: string;
  readonly workingDirectory?: string;
  readonly modelServerUrl?: string;
  readonly relayUrl?: string;
  readonly consentPort?: number;
}

/**
 * Sanctuary Protocol OS-isolated systemd system unit: runs Olympus under a dedicated
 * service user (default `olympus`) separate from any human / agent shell account.
 */
export function renderSystemdSystemUnit(opts: SystemdSystemUnitOptions): string {
  const user = opts.user ?? 'olympus';
  const group = opts.group ?? user;
  const cmd = [opts.execPath, ...(opts.args ?? [])].join(' ');
  return [
    '[Unit]',
    'Description=Olympus Memory Engine (OS-isolated)',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${user}`,
    `Group=${group}`,
    ...(opts.workingDirectory ? [`WorkingDirectory=${opts.workingDirectory}`] : []),
    `ExecStart=${cmd}`,
    `Environment="${ENV_DATA_DIR}=${opts.dataDir}"`,
    `Environment="${ENV_PORT}=${opts.port}"`,
    ...(opts.dashboardBaseUrl
      ? [`Environment="${ENV_DASHBOARD_BASE_URL}=${opts.dashboardBaseUrl}"`]
      : []),
    ...(opts.modelServerUrl
      ? [`Environment="OLYMPUS_MODEL_SERVER_URL=${opts.modelServerUrl}"`]
      : []),
    'Restart=always',
    'RestartSec=5',
    'UMask=0077',
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    `ReadWritePaths=${opts.dataDir}`,
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectControlGroups=yes',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

export function renderRelaySystemdSystemUnit(opts: SystemdSystemUnitOptions): string {
  const user = opts.user ?? 'olympus';
  const group = opts.group ?? user;
  const cmd = [opts.execPath, ...(opts.args ?? [])].join(' ');
  return [
    '[Unit]',
    'Description=Olympus Remote MCP Relay Bridge (OS-isolated)',
    'After=network-online.target olympus-v2.service',
    'Requires=olympus-v2.service',
    '',
    '[Service]',
    'Type=simple',
    `User=${user}`,
    `Group=${group}`,
    ...(opts.workingDirectory ? [`WorkingDirectory=${opts.workingDirectory}`] : []),
    `ExecStart=${cmd}`,
    `Environment="${ENV_DATA_DIR}=${opts.dataDir}"`,
    `Environment="${ENV_PORT}=${opts.port}"`,
    ...(opts.relayUrl ? [`Environment="OLYMPUS_RELAY_URL=${opts.relayUrl}"`] : []),
    ...(opts.consentPort !== undefined
      ? [`Environment="OLYMPUS_RELAY_CONSENT_PORT=${opts.consentPort}"`]
      : []),
    'Restart=always',
    'RestartSec=5',
    'UMask=0077',
    'NoNewPrivileges=yes',
    'PrivateTmp=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    `ReadWritePaths=${opts.dataDir}`,
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

export function renderLaunchdAgentPlist(opts: ServiceFileOptions): string {
  const argsXml = [opts.execPath, ...(opts.args ?? [])]
    .map((a) => `    <string>${escXml(a)}</string>`)
    .join('\n');
  const logDir = opts.logDir ?? opts.dataDir;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    '  <key>Label</key><string>ai.olympusplugin.engine</string>',
    '  <key>ProgramArguments</key><array>',
    argsXml,
    '  </array>',
    '  <key>EnvironmentVariables</key><dict>',
    `    <key>${ENV_DATA_DIR}</key><string>${escXml(opts.dataDir)}</string>`,
    `    <key>${ENV_PORT}</key><string>${opts.port}</string>`,
    ...(opts.dashboardBaseUrl
      ? [
          `    <key>${ENV_DASHBOARD_BASE_URL}</key><string>${escXml(opts.dashboardBaseUrl)}</string>`,
        ]
      : []),
    '  </dict>',
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    `  <key>StandardOutPath</key><string>${escXml(join(logDir, 'engine.stdout.log'))}</string>`,
    `  <key>StandardErrorPath</key><string>${escXml(join(logDir, 'engine.stderr.log'))}</string>`,
    '</dict></plist>',
    '',
  ].join('\n');
}

async function inspectUnsandboxedShell(
  homeDir?: string,
): Promise<{ readonly detected: boolean; readonly detail: string }> {
  if (!homeDir || !isAbsolute(homeDir)) {
    return {
      detected: false,
      detail:
        'Home folder not passed to engine; cannot check for local agent harness state ' +
        '(cannot see sandboxing settings of external processes or other accounts).',
    };
  }
  let user = 'current account';
  try {
    user = userInfo().username;
  } catch {
    // Strip-down environments may lack /etc/passwd entries.
  }
  const found: string[] = [];
  for (const dir of [
    join(homeDir, '.openclaw'),
    join(homeDir, '.claude'),
    join(homeDir, '.codex'),
  ]) {
    try {
      await access(dir);
      found.push(dir);
    } catch {
      // Directory absent.
    }
  }
  if (found.length > 0) {
    return {
      detected: true,
      detail:
        `Agent harness state (${found.join(', ')}) shares OS account "${user}" with the engine; ` +
        'an unsandboxed shell on this account is outside P9 ' +
        '(cannot inspect external harness sandbox flags).',
    };
  }
  return {
    detected: false,
    detail:
      `No local agent harness state seen under OS account "${user}" ` +
      '(cannot see sandboxing settings of external processes or other accounts).',
  };
}

export interface DoctorContext {
  readonly readyForReads: boolean;
  readonly port: number;
  readonly storeOpen: boolean;
  readonly tokens: readonly SurfaceTokenRecord[];
  readonly passkeys: readonly PasskeySummary[];
  readonly limits: ResolvedLimits;
  readonly pendingRestartLimits?: readonly LimitName[];
  readonly savedLimitsError?: string;
  readonly journalClearOwedSince?: number | null;
  readonly failedBackgroundParts?: readonly BackgroundStartPart[];
  readonly homeDir?: string;
}

export async function runEngineDoctor(ctx: DoctorContext): Promise<{
  readonly checks: readonly DoctorCheck[];
  readonly passkeys: readonly PasskeySummary[];
  readonly summary: string;
}> {
  const active = ctx.tokens.filter((t) => t.revoked_at === null);
  const surfaces = [...new Set(active.map((t) => t.surface))].sort();
  const day = (ms: number): string => new Date(ms).toISOString().split('T')[0] ?? 'unknown';
  const shellObs = await inspectUnsandboxedShell(ctx.homeDir);

  const passkeyMsg =
    ctx.passkeys.length > 0
      ? ctx.passkeys.map((p) => `${p.label} (${p.rp_id}, added ${day(p.created_at)})`).join('; ')
      : 'No passkeys registered (unclaimed)';

  const limitIssues: string[] = [];
  if (ctx.limits.unapprovedRaises.length > 0) {
    limitIssues.push(
      `Unapproved privacy limit raise(s) ignored: ${ctx.limits.unapprovedRaises.join(', ')}`,
    );
  }
  if (ctx.pendingRestartLimits && ctx.pendingRestartLimits.length > 0) {
    limitIssues.push(
      `Saved limits differ from limits in force (restart required): ${ctx.pendingRestartLimits.join(', ')}`,
    );
  }
  if (ctx.savedLimitsError) {
    limitIssues.push(`Saved limits.yaml could not be read: ${ctx.savedLimitsError}`);
  }
  const limitsCheck: DoctorCheck =
    limitIssues.length > 0
      ? { name: 'limits', status: 'warn', message: limitIssues.join('; ') }
      : { name: 'limits', status: 'ok', message: 'All limits within approved caps' };

  const checks: DoctorCheck[] = [
    {
      name: 'engine',
      status: ctx.readyForReads ? 'ok' : 'fail',
      message: ctx.readyForReads
        ? `Engine up on ${ENGINE_DEFAULT_HOST}:${ctx.port}`
        : 'Engine not ready for reads',
    },
    {
      name: 'store',
      status: ctx.storeOpen ? 'ok' : 'fail',
      message: ctx.storeOpen ? 'Store open' : 'Store unavailable',
    },
    {
      name: 'surface_tokens',
      status: active.length > 0 ? 'ok' : 'warn',
      message:
        active.length > 0
          ? `${active.length} active token(s): ${surfaces.join(', ')}`
          : 'No active surface tokens',
    },
    {
      name: 'passkeys',
      status: ctx.passkeys.length > 0 ? 'ok' : 'warn',
      message: passkeyMsg,
    },
    limitsCheck,
    {
      name: 'os_shell_isolation',
      status: shellObs.detected ? 'warn' : 'ok',
      message: shellObs.detail,
    },
  ];

  if (ctx.journalClearOwedSince !== undefined && ctx.journalClearOwedSince !== null) {
    checks.push({
      name: 'journal_clear',
      status: 'warn',
      message:
        'Removing Secret text from the database journal file is waiting because another program ' +
        `has the database open (since ${new Date(ctx.journalClearOwedSince).toISOString()}).`,
    });
  }

  for (const part of ctx.failedBackgroundParts ?? []) {
    checks.push({
      name: `background_${part}`,
      status: 'fail',
      message: `Background ${part} failed to start`,
    });
  }

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  const summary =
    fails > 0
      ? `Doctor found ${fails} failure(s) and ${warns} warning(s).`
      : warns > 0
        ? `Doctor passed with ${warns} warning(s).`
        : 'Doctor passed: all checks ok.';
  return { checks, passkeys: ctx.passkeys, summary };
}
