// Wall 1 file-and-network sandbox resolution, scratch lifecycle, and child process runner.
// Confines children to one read-only input file and one empty scratch directory, with no network.

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export type SandboxBackend = 'darwin-sandbox-exec' | 'linux-bwrap' | 'linux-systemd-run' | 'custom';

export interface SandboxFileScope {
  readonly inputPath?: string;
  readonly scratchDir: string;
  readonly extraReadPaths?: readonly string[];
}

export interface SandboxCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly backend: SandboxBackend;
  readonly cleanup?: () => void;
}

type SandboxWrapper = (
  cmd: string,
  args: readonly string[],
  scope: SandboxFileScope,
) => SandboxCommand;

export type SandboxResolution =
  | { readonly ok: true; readonly backend: SandboxBackend; readonly wrap: SandboxWrapper }
  | { readonly ok: false; readonly reason: string };

export type SandboxProbe = (platform: NodeJS.Platform) => SandboxResolution;

export interface SystemdBinaries {
  readonly systemdRun?: string;
  readonly systemctl?: string;
}

export interface SandboxedChildOptions {
  readonly sandbox: SandboxResolution;
  readonly scope: SandboxFileScope;
  readonly command: string;
  readonly args: readonly string[];
  readonly stallMs: number;
  readonly label: string;
  readonly stdinText?: string;
  readonly signal?: AbortSignal;
  readonly onStdoutLine?: (line: string) => void;
  readonly onStderrLine?: (line: string) => void;
}

export interface SandboxedChildResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stalled: boolean;
  readonly aborted: boolean;
  readonly error?: string;
}

const DARWIN_SYSTEM_READ =
  '/System /usr /bin /sbin /Library /dev /private/etc /private/var/db /opt/homebrew /usr/local'.split(
    ' ',
  );
const LINUX_SYSTEM_RO =
  '/usr /bin /sbin /lib /lib64 /lib32 /etc/ld.so.cache /etc/ld.so.conf /etc/ld.so.conf.d /etc/alternatives /etc/ssl /opt'.split(
    ' ',
  );
const LINUX_INACCESSIBLE = '/tmp /var/tmp /media /mnt /run/media'.split(' ');
const DARWIN_HEADER =
  '(version 1)\n(deny default)\n(allow process-exec)\n(allow process-fork)\n(allow signal (target self))\n(allow sysctl-read)\n(allow mach-lookup)\n(allow file-map-executable)\n(allow file-read-metadata)';
const BWRAP_BASE =
  '--unshare-net --die-with-parent --new-session --tmpfs / --dev /dev --proc /proc'.split(' ');
const SYSTEMD_PROPS =
  'PrivateNetwork=yes KillMode=control-group NoNewPrivileges=yes ProtectSystem=strict ProtectHome=yes'.split(
    ' ',
  );
const SYSTEMD_RUN_FLAGS = '--pipe --wait --collect'.split(' ');
const SYSTEMCTL_KILL = 'kill --signal=SIGKILL --kill-who=all'.split(' ');

let systemdUnitSeq = 0;

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function escapeSeatbeltPath(target: string): string {
  if (/[\0\r\n]/.test(target)) throw new Error('Unsafe control character in sandbox path');
  return target.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isDirSync(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** Creates an empty scratch directory, passes its canonical path to fn, and always removes it. */
export async function withScratchDir<T>(fn: (scratchDir: string) => Promise<T>): Promise<T> {
  const real = await realpath(await mkdtemp(join(tmpdir(), 'olympus-extract-')));
  try {
    return await fn(real);
  } finally {
    await rm(real, { recursive: true, force: true }).catch(() => {});
  }
}

/** Finds the workspace/package code root for a JS reader module (never home or temp). */
export function findReaderCodeRoot(modulePath: string): string {
  const realMod = safeRealpath(modulePath);
  const stop = new Set([safeRealpath(homedir()), safeRealpath(tmpdir()), '/']);
  let best: string | null = null;
  for (let cur = dirname(realMod); !stop.has(cur); ) {
    if (existsSync(join(cur, 'package.json'))) best = cur;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return best ?? realMod;
}

export async function readStdinJson<T>(): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}

export function writeStdoutLine(line: string): Promise<void> {
  return new Promise((res, rej) => {
    process.stdout.write(`${line}\n`, (err) => (err ? rej(err) : res()));
  });
}

/** Builds a macOS Seatbelt deny-default profile confining network and all file opens. */
export function buildDarwinProfile(cmd: string, scope: SandboxFileScope): string {
  const scratch = safeRealpath(scope.scratchDir);
  const readClauses = [
    '(literal "/")',
    ...DARWIN_SYSTEM_READ.map((p) => `(subpath "${escapeSeatbeltPath(p)}")`),
  ];
  if (isAbsolute(cmd)) {
    const realCmd = safeRealpath(cmd);
    readClauses.push(`(literal "${escapeSeatbeltPath(realCmd)}")`);
    if (realCmd !== cmd) readClauses.push(`(literal "${escapeSeatbeltPath(cmd)}")`);
  }
  for (const extra of scope.extraReadPaths ?? []) {
    const realExtra = safeRealpath(extra);
    readClauses.push(
      `(${isDirSync(realExtra) ? 'subpath' : 'literal'} "${escapeSeatbeltPath(realExtra)}")`,
    );
  }
  const lines = [DARWIN_HEADER, `(allow file-read-data ${readClauses.join(' ')})`];
  if (scope.inputPath) {
    const realInput = safeRealpath(scope.inputPath);
    lines.push(
      `(deny file-read-data (subpath "${escapeSeatbeltPath(dirname(realInput))}"))`,
      `(allow file-read-data (literal "${escapeSeatbeltPath(realInput)}"))`,
    );
  }
  lines.push(
    `(allow file-read* file-write* (subpath "${escapeSeatbeltPath(scratch)}"))`,
    '(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper"))',
  );
  return lines.join('\n');
}

/** Builds a Linux bubblewrap command with isolated network and fresh empty tmpfs root. */
export function buildBwrapCommand(
  cmd: string,
  args: readonly string[],
  scope: SandboxFileScope,
  bwrapBin = 'bwrap',
): SandboxCommand {
  const scratch = safeRealpath(scope.scratchDir);
  const bwrapArgs = [...BWRAP_BASE, '--chdir', scratch];
  for (const p of LINUX_SYSTEM_RO) bwrapArgs.push('--ro-bind-try', p, p);
  const seen = new Set<string>(LINUX_SYSTEM_RO);
  const addRo = (p: string): void => {
    const rp = safeRealpath(p);
    if (!seen.has(rp)) {
      seen.add(rp);
      bwrapArgs.push('--ro-bind', rp, rp);
    }
  };
  if (isAbsolute(cmd)) addRo(cmd);
  for (const extra of scope.extraReadPaths ?? []) addRo(extra);
  if (scope.inputPath) {
    const realInput = safeRealpath(scope.inputPath);
    bwrapArgs.push('--ro-bind', realInput, realInput);
  }
  bwrapArgs.push('--bind', scratch, scratch, '--', cmd, ...args);
  return { command: bwrapBin, args: bwrapArgs, backend: 'linux-bwrap' };
}

/** Builds a Linux systemd-run transient service confining network and filesystem paths. */
export function buildSystemdRunCommand(
  cmd: string,
  args: readonly string[],
  userMode: boolean,
  scope: SandboxFileScope,
  binaries?: SystemdBinaries,
): SandboxCommand {
  systemdUnitSeq += 1;
  const unit = `olympus-extract-${process.pid}-${systemdUnitSeq}.service`;
  const scopeFlags = userMode ? ['--user'] : [];
  const scratch = safeRealpath(scope.scratchDir);
  const propList = [
    ...SYSTEMD_PROPS,
    `WorkingDirectory=${scratch}`,
    ...LINUX_INACCESSIBLE.map((d) => `InaccessiblePaths=${d}`),
  ];
  if (scope.inputPath) {
    const realInput = safeRealpath(scope.inputPath);
    propList.push(`InaccessiblePaths=${dirname(realInput)}`, `BindReadOnlyPaths=${realInput}`);
  }
  propList.push(`BindPaths=${scratch}`, `ReadWritePaths=${scratch}`);
  const cleanup = (): void => {
    spawnSync(binaries?.systemctl ?? 'systemctl', [...scopeFlags, ...SYSTEMCTL_KILL, unit], {
      stdio: 'ignore',
    });
  };
  return {
    command: binaries?.systemdRun ?? 'systemd-run',
    backend: 'linux-systemd-run',
    cleanup,
    args: [
      ...scopeFlags,
      '--unit',
      unit,
      ...SYSTEMD_RUN_FLAGS,
      ...propList.flatMap((p) => ['-p', p]),
      '--',
      cmd,
      ...args,
    ],
  };
}

function probeFileConfinement(wrap: SandboxWrapper): { ok: true } | { ok: false; reason: string } {
  const dir = safeRealpath(mkdtempSync(join(tmpdir(), 'olympus-sb-probe-')));
  try {
    const inputPath = join(dir, 'in.txt');
    const siblingPath = join(dir, 'sib.txt');
    const scratchDir = join(dir, 'scratch');
    writeFileSync(inputPath, 'ok', 'utf8');
    writeFileSync(siblingPath, 'secret', 'utf8');
    mkdirSync(scratchDir);
    const wrapped = wrap(
      '/bin/sh',
      ['-c', 'cat "$1" >/dev/null && ! cat "$2" 2>/dev/null', 'sh', inputPath, siblingPath],
      { inputPath, scratchDir },
    );
    const res = spawnSync(wrapped.command, [...wrapped.args], { stdio: 'pipe', cwd: scratchDir });
    if (!res.error && res.status === 0) return { ok: true };
    return {
      ok: false,
      reason:
        res.error?.message || res.stderr?.toString('utf8').trim() || `exit ${String(res.status)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function resolveFileSandbox(
  platform: NodeJS.Platform = process.platform,
): SandboxResolution {
  if (platform === 'darwin') {
    const cmd = '/usr/bin/sandbox-exec';
    const wrap: SandboxWrapper = (t, a, scope) => ({
      command: cmd,
      args: ['-p', buildDarwinProfile(t, scope), t, ...a],
      backend: 'darwin-sandbox-exec',
    });
    const check = probeFileConfinement(wrap);
    return check.ok
      ? { ok: true, backend: 'darwin-sandbox-exec', wrap }
      : { ok: false, reason: `macOS file-and-network sandbox unavailable: ${check.reason}` };
  }
  if (platform === 'linux') {
    const failures: string[] = [];
    const bwrapWrap: SandboxWrapper = (t, a, s) => buildBwrapCommand(t, a, s);
    const bwrapCheck = probeFileConfinement(bwrapWrap);
    if (bwrapCheck.ok) return { ok: true, backend: 'linux-bwrap', wrap: bwrapWrap };
    failures.push(`bwrap: ${bwrapCheck.reason}`);
    const ctl = spawnSync('systemctl', ['--version'], { stdio: 'pipe' });
    for (const [label, userMode] of [
      ['systemd-run', false],
      ['systemd-run --user', true],
    ] as const) {
      if (ctl.error || ctl.status !== 0) {
        failures.push(`${label}: systemctl unavailable`);
        continue;
      }
      const wrap: SandboxWrapper = (t, a, s) => buildSystemdRunCommand(t, a, userMode, s);
      const check = probeFileConfinement(wrap);
      if (check.ok) return { ok: true, backend: 'linux-systemd-run', wrap };
      failures.push(`${label}: ${check.reason}`);
    }
    return {
      ok: false,
      reason: `Linux file-and-network sandbox unavailable (install bubblewrap or configure systemd-run): ${failures.join('; ')}`,
    };
  }
  return { ok: false, reason: `No file-and-network sandbox supported on platform "${platform}"` };
}

function failChild(error: string, aborted = false): Promise<SandboxedChildResult> {
  return Promise.resolve({
    ok: false,
    exitCode: null,
    signal: null,
    stalled: false,
    aborted,
    error,
  });
}

export function runSandboxedChild(opts: SandboxedChildOptions): Promise<SandboxedChildResult> {
  if (!opts.sandbox.ok) return failChild(opts.sandbox.reason);
  if (opts.signal?.aborted) return failChild('aborted', true);
  const wrapped = opts.sandbox.wrap(opts.command, opts.args, opts.scope);
  return new Promise((resolvePromise) => {
    const detached = process.platform !== 'win32';
    const child = spawn(wrapped.command, [...wrapped.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: opts.scope.scratchDir,
      detached,
    });
    let settled = false;
    let stalled = false;
    let aborted = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let timer: ReturnType<typeof setTimeout> | null = null;

    const killTree = (): void => {
      try {
        wrapped.cleanup?.();
      } catch {}
      try {
        if (detached && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {}
      }
    };
    const resetTimer = (): void => {
      if (timer !== null) clearTimeout(timer);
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
    const feed = (buf: string, onLine?: (l: string) => void): string => {
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        onLine?.(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
      return buf;
    };
    const finish = (code: number | null, sig: NodeJS.Signals | null, spawnErr?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (stdoutBuf.length > 0) opts.onStdoutLine?.(stdoutBuf);
      if (stderrBuf.length > 0) opts.onStderrLine?.(stderrBuf);
      resolvePromise({
        ok: !spawnErr && !stalled && !aborted && code === 0,
        exitCode: code,
        signal: sig,
        stalled,
        aborted,
        error: spawnErr,
      });
    };

    opts.signal?.addEventListener('abort', onAbort, { once: true });
    resetTimer();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      resetTimer();
      stdoutBuf = feed(stdoutBuf + chunk, opts.onStdoutLine);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      resetTimer();
      stderrBuf = feed(stderrBuf + chunk, opts.onStderrLine);
    });
    child.stdin.on('error', () => {});
    if (opts.stdinText !== undefined) child.stdin.write(opts.stdinText);
    child.stdin.end();
    child.on('error', (err) => finish(null, null, err.message));
    child.on('close', (code, sig) => finish(code, sig));
  });
}
