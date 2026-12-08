// No-network sandbox resolution, systemd transient-unit cleanup, and child process runner.
// Enforces silence-only stall kills (Plan 3.2, R37) and stdio framing helpers.

import { spawn, spawnSync } from 'node:child_process';

export type SandboxBackend =
  | 'darwin-sandbox-exec'
  | 'linux-unshare'
  | 'linux-systemd-run'
  | 'custom';

export interface SandboxCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly backend: SandboxBackend;
  readonly cleanup?: () => void;
}

export type SandboxResolution =
  | {
      readonly ok: true;
      readonly backend: SandboxBackend;
      readonly wrap: (cmd: string, args: readonly string[]) => SandboxCommand;
    }
  | { readonly ok: false; readonly reason: string };

export type SandboxProbe = (platform: NodeJS.Platform) => SandboxResolution;

export interface SystemdBinaries {
  readonly systemdRun?: string;
  readonly systemctl?: string;
}

export interface SandboxedChildOptions {
  readonly sandbox: SandboxResolution;
  readonly command: string;
  readonly args: readonly string[];
  readonly stallMs: number;
  readonly label: string;
  readonly stdinText?: string;
  readonly signal?: AbortSignal;
  readonly onStdoutLine?: (line: string) => void;
  readonly onStderrLine?: (line: string) => void;
  readonly onActivity?: () => void;
}

export interface SandboxedChildResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stalled: boolean;
  readonly aborted: boolean;
  readonly stderrTail: string;
  readonly error?: string;
}

const MACOS_PROFILE = '(version 1) (allow default) (deny network*)';
let systemdUnitSeq = 0;

export async function readStdinJson<T>(): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

export function writeStdoutLine(line: string): Promise<void> {
  return new Promise((res, rej) => {
    process.stdout.write(`${line}\n`, (err) => {
      if (err) {
        rej(err);
      } else {
        res();
      }
    });
  });
}

function probeBinary(
  cmd: string,
  args: readonly string[],
): { ok: true } | { ok: false; reason: string } {
  const res = spawnSync(cmd, [...args], { stdio: 'pipe' });
  if (!res.error && res.status === 0) {
    return { ok: true };
  }
  const reason =
    res.error?.message || res.stderr?.toString('utf8').trim() || `exit ${String(res.status)}`;
  return { ok: false, reason };
}

/** Builds a systemd-run transient service whose cleanup kills the service cgroup via systemctl. */
export function buildSystemdRunCommand(
  cmd: string,
  args: readonly string[],
  userMode: boolean,
  binaries?: SystemdBinaries,
): SandboxCommand {
  systemdUnitSeq += 1;
  const unit = `olympus-extract-${process.pid}-${systemdUnitSeq}.service`;
  const scope = userMode ? ['--user'] : [];
  const systemdRunBin = binaries?.systemdRun ?? 'systemd-run';
  const systemctlBin = binaries?.systemctl ?? 'systemctl';
  const cleanup = (): void => {
    spawnSync(
      systemctlBin,
      [...scope, 'kill', '--signal=SIGKILL', '--kill-who=all', unit],
      { stdio: 'ignore' },
    );
  };
  return {
    command: systemdRunBin,
    backend: 'linux-systemd-run',
    cleanup,
    args: [
      ...scope,
      '--unit',
      unit,
      '--pipe',
      '--wait',
      '--collect',
      '-p',
      'PrivateNetwork=yes',
      '-p',
      'KillMode=control-group',
      '--',
      cmd,
      ...args,
    ],
  };
}

export function resolveNoNetworkSandbox(
  platform: NodeJS.Platform = process.platform,
): SandboxResolution {
  if (platform === 'darwin') {
    const cmd = '/usr/bin/sandbox-exec';
    const check = probeBinary(cmd, ['-p', MACOS_PROFILE, 'true']);
    if (!check.ok) {
      return { ok: false, reason: `macOS no-network sandbox unavailable: ${check.reason}` };
    }
    return {
      ok: true,
      backend: 'darwin-sandbox-exec',
      wrap: (t, a) => ({
        command: cmd,
        args: ['-p', MACOS_PROFILE, t, ...a],
        backend: 'darwin-sandbox-exec',
      }),
    };
  }
  if (platform === 'linux') {
    const failures: string[] = [];
    const unshareModes = [
      ['unshare -n', ['-n', '--']],
      ['unshare -U -r -n', ['-U', '-r', '-n', '--']],
    ] as const;
    for (const [label, prefix] of unshareModes) {
      const check = probeBinary('unshare', [...prefix, 'true']);
      if (check.ok) {
        return {
          ok: true,
          backend: 'linux-unshare',
          wrap: (t, a) => ({
            command: 'unshare',
            args: [...prefix, t, ...a],
            backend: 'linux-unshare',
          }),
        };
      }
      failures.push(`${label}: ${check.reason}`);
    }
    const ctlCheck = probeBinary('systemctl', ['--version']);
    const systemdModes = [
      ['systemd-run', false],
      ['systemd-run --user', true],
    ] as const;
    for (const [label, userMode] of systemdModes) {
      if (!ctlCheck.ok) {
        failures.push(`${label}: systemctl unavailable (${ctlCheck.reason})`);
        continue;
      }
      const probe = buildSystemdRunCommand('true', [], userMode);
      const check = probeBinary(probe.command, probe.args);
      if (check.ok) {
        return {
          ok: true,
          backend: 'linux-systemd-run',
          wrap: (t, a) => buildSystemdRunCommand(t, a, userMode),
        };
      }
      failures.push(`${label}: ${check.reason}`);
    }
    return { ok: false, reason: `Linux no-network sandbox unavailable (${failures.join('; ')})` };
  }
  return { ok: false, reason: `No no-network sandbox supported on platform "${platform}"` };
}

export function runSandboxedChild(opts: SandboxedChildOptions): Promise<SandboxedChildResult> {
  if (!opts.sandbox.ok) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      signal: null,
      stalled: false,
      aborted: false,
      stderrTail: '',
      error: opts.sandbox.reason,
    });
  }
  if (opts.signal?.aborted) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      signal: null,
      stalled: false,
      aborted: true,
      stderrTail: '',
      error: 'aborted',
    });
  }
  const wrapped = opts.sandbox.wrap(opts.command, opts.args);
  return new Promise((resolvePromise) => {
    const detached = process.platform !== 'win32';
    const child = spawn(wrapped.command, [...wrapped.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      detached,
    });
    let settled = false;
    let stalled = false;
    let aborted = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let lastStderrLine = '';
    let timer: ReturnType<typeof setTimeout> | null = null;

    const killTree = (): void => {
      try {
        wrapped.cleanup?.();
      } catch {
        // best-effort sandbox unit cleanup
      }
      try {
        if (detached && child.pid) {
          process.kill(-child.pid, 'SIGKILL');
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
      }
    };
    const clearTimer = (): void => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const resetTimer = (): void => {
      clearTimer();
      timer = setTimeout(() => {
        stalled = true;
        killTree();
      }, opts.stallMs);
      timer.unref?.();
    };
    const onAbort = (): void => {
      aborted = true;
      killTree();
    };
    const feed = (buf: string, onLine?: (l: string) => void, trackErr = false): string => {
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (trackErr && line.trim()) {
          lastStderrLine = line.trim();
        }
        onLine?.(line);
      }
      return buf;
    };
    const finish = (
      exitCode: number | null,
      sig: NodeJS.Signals | null,
      spawnErr?: string,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimer();
      opts.signal?.removeEventListener('abort', onAbort);
      if (stdoutBuf.length > 0) {
        opts.onStdoutLine?.(stdoutBuf);
        stdoutBuf = '';
      }
      if (stderrBuf.length > 0) {
        if (stderrBuf.trim()) {
          lastStderrLine = stderrBuf.trim();
        }
        opts.onStderrLine?.(stderrBuf);
        stderrBuf = '';
      }
      resolvePromise({
        ok: !spawnErr && !stalled && !aborted && exitCode === 0,
        exitCode,
        signal: sig,
        stalled,
        aborted,
        stderrTail: lastStderrLine,
        error: spawnErr,
      });
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    resetTimer();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      resetTimer();
      opts.onActivity?.();
      stdoutBuf = feed(stdoutBuf + chunk, opts.onStdoutLine);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      resetTimer();
      opts.onActivity?.();
      stderrBuf = feed(stderrBuf + chunk, opts.onStderrLine, true);
    });
    child.stdin.on('error', () => {
      // ignore EPIPE if child exited early
    });
    if (opts.stdinText !== undefined) {
      child.stdin.write(opts.stdinText);
    }
    child.stdin.end();
    child.on('error', (err) => finish(null, null, err.message));
    child.on('close', (code, sig) => finish(code, sig));
  });
}
