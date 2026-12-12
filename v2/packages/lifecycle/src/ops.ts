// Lifecycle ops: "Update now" updater and server secure-tunnel helper (M4, Plan §3.3, R26, R43, R50).
// No staged rollback per R26 ("Downtime is free: a bad install is fixed and installed again").

import { spawn } from 'node:child_process';
import type { Limits } from '@olympus/memory-core';

const HOST_SAFE_RE = /^[A-Za-z0-9._:@-]+$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const MIN_PORT = 1024; // number-ok: unprivileged TCP port floor
const MAX_PORT = 65_535; // number-ok: TCP port ceiling

export interface ReleaseInfo {
  readonly version: string;
  readonly notes?: string;
  readonly release_url?: string;
}
export interface UpdateCheckOptions {
  readonly currentVersion: string;
  readonly releaseUrl?: string;
  readonly limits: Limits;
  readonly fetchImpl?: typeof fetch;
  readonly fetchLatest?: () => Promise<ReleaseInfo | null>;
}
export interface UpdateCheckResult {
  readonly status: 'up_to_date' | 'update_available' | 'unavailable';
  readonly current_version: string;
  readonly latest_version: string | null;
  readonly release_url?: string;
  readonly notes?: string;
  readonly message: string;
}
export interface UpdateNowOptions extends UpdateCheckOptions {
  readonly installRelease?: (
    info: ReleaseInfo,
  ) => Promise<{ readonly ok: boolean; readonly message: string }>;
  readonly updateCommand?: readonly [string, ...string[]];
}
export interface UpdateNowResult {
  readonly status: 'up_to_date' | 'updated' | 'unavailable' | 'failed';
  readonly current_version: string;
  readonly latest_version: string | null;
  readonly message: string;
}
export interface ServerTunnelOptions {
  readonly sshHost: string;
  readonly remotePort: number;
  readonly localPort?: number;
}
export interface ServerTunnelPlan {
  readonly ssh_host: string;
  readonly local_port: number;
  readonly remote_port: number;
  readonly command: string;
  readonly dashboard_url: string;
}

export function compareSemver(a: string, b: string): number {
  const [ma, mb] = [SEMVER_RE.exec(a.trim()), SEMVER_RE.exec(b.trim())];
  if (!ma || !mb) return a.trim().localeCompare(b.trim());
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const [aPre, bPre] = [a.includes('-'), b.includes('-')];
  return aPre === bPre ? 0 : aPre ? -1 : 1;
}

async function defaultFetchLatest(
  url: string,
  limits: Limits,
  fetchImpl: typeof fetch,
): Promise<ReleaseInfo | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limits.MODEL_CONNECT_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as Record<string, unknown>;
    const ver =
      typeof raw.version === 'string'
        ? raw.version
        : typeof raw.tag_name === 'string'
          ? raw.tag_name.replace(/^v/, '')
          : null;
    if (!ver) return null;
    const notes =
      typeof raw.notes === 'string'
        ? raw.notes
        : typeof raw.body === 'string'
          ? raw.body.slice(0, 400) // number-ok: concise release-notes preview cap
          : undefined;
    return {
      version: ver.trim(),
      ...(notes ? { notes } : {}),
      ...(typeof raw.html_url === 'string' ? { release_url: raw.html_url } : {}),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function checkForUpdate(options: UpdateCheckOptions): Promise<UpdateCheckResult> {
  const latest = options.fetchLatest
    ? await options.fetchLatest()
    : options.releaseUrl
      ? await defaultFetchLatest(options.releaseUrl, options.limits, options.fetchImpl ?? fetch)
      : null;
  if (!latest) {
    return {
      status: 'unavailable',
      current_version: options.currentVersion,
      latest_version: null,
      message: options.releaseUrl
        ? 'Could not reach the release feed right now.'
        : 'No release feed URL is configured on this installation.',
    };
  }
  const upToDate = compareSemver(latest.version, options.currentVersion) <= 0;
  return {
    status: upToDate ? 'up_to_date' : 'update_available',
    current_version: options.currentVersion,
    latest_version: latest.version,
    ...(latest.release_url ? { release_url: latest.release_url } : {}),
    ...(!upToDate && latest.notes ? { notes: latest.notes } : {}),
    message: upToDate
      ? `Olympus v${options.currentVersion} is up to date.`
      : `Olympus v${latest.version} is available (currently v${options.currentVersion}).`,
  };
}

function runCommandWithTimeout(
  cmd: readonly [string, ...string[]],
  timeoutMs: number,
): Promise<{ readonly ok: boolean; readonly message: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd[0], cmd.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 2_048) stderr += chunk.toString('utf8'); // number-ok: bounded stderr capture
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      resolve({ ok: false, message: 'Update command timed out.' });
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, message: `Update command failed to start: ${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(
        code === 0
          ? { ok: true, message: 'Update installed. Restart Olympus to apply.' }
          : { ok: false, message: stderr.trim() || `Update exited with code ${code}.` },
      );
    });
  });
}

export async function runUpdateNow(options: UpdateNowOptions): Promise<UpdateNowResult> {
  const check = await checkForUpdate(options);
  if (check.status !== 'update_available' || !check.latest_version) {
    return {
      status: check.status === 'up_to_date' ? 'up_to_date' : 'unavailable',
      current_version: check.current_version,
      latest_version: check.latest_version,
      message: check.message,
    };
  }
  const info: ReleaseInfo = {
    version: check.latest_version,
    ...(check.notes ? { notes: check.notes } : {}),
    ...(check.release_url ? { release_url: check.release_url } : {}),
  };
  const outcome = options.installRelease
    ? await options.installRelease(info)
    : options.updateCommand
      ? await runCommandWithTimeout(options.updateCommand, options.limits.HELPER_COMMAND_STALL_MS)
      : {
          ok: false,
          message:
            'No automatic updater command is configured; update via git pull and restart the service.',
        };
  return {
    status: outcome.ok ? 'updated' : 'failed',
    current_version: options.currentVersion,
    latest_version: info.version,
    message: outcome.message,
  };
}

export function buildServerTunnelPlan(options: ServerTunnelOptions): ServerTunnelPlan {
  const host = options.sshHost.trim();
  if (!host || !HOST_SAFE_RE.test(host)) {
    throw new Error(
      'sshHost must contain only hostname/user characters (letters, digits, . _ : @ -)',
    );
  }
  const [remotePort, localPort] = [
    Math.trunc(options.remotePort),
    Math.trunc(options.localPort ?? options.remotePort),
  ];
  if (
    remotePort < MIN_PORT ||
    remotePort > MAX_PORT ||
    localPort < MIN_PORT ||
    localPort > MAX_PORT
  ) {
    throw new Error(`Tunnel ports must be between ${MIN_PORT} and ${MAX_PORT}.`);
  }
  return {
    ssh_host: host,
    local_port: localPort,
    remote_port: remotePort,
    command: `ssh -N -L ${localPort}:127.0.0.1:${remotePort} ${host}`,
    dashboard_url: `http://localhost:${localPort}/`,
  };
}

export async function checkLoopbackTunnel(options: {
  readonly localPort: number;
  readonly limits: Limits;
  readonly fetchImpl?: typeof fetch;
}): Promise<{ readonly reachable: boolean; readonly url: string; readonly detail: string }> {
  const url = `http://127.0.0.1:${Math.trunc(options.localPort)}/healthz`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.limits.MODEL_CONNECT_TIMEOUT_MS);
  try {
    const res = await (options.fetchImpl ?? fetch)(url, { signal: controller.signal });
    return res.ok
      ? { reachable: true, url, detail: 'Engine loopback endpoint is reachable.' }
      : { reachable: false, url, detail: `Endpoint replied with HTTP ${res.status}.` };
  } catch {
    return {
      reachable: false,
      url,
      detail: 'No engine answered on that local port. Start the SSH tunnel first.',
    };
  } finally {
    clearTimeout(timer);
  }
}
