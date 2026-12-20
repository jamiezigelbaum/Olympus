// Wall 1 file-and-network sandbox: one child view list, platform command builders,
// search-path executable resolution, and the single child-spawn site for real extraction work.

import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import type { OwnedDir } from '@olympus/memory-core/owned-dir';
import { assertAbsolutePath, withProbeScratchDir } from './scratch.ts';

export type SandboxBackend = 'darwin-sandbox-exec' | 'linux-bwrap' | 'custom';

export interface SandboxFileScope {
  readonly inputPath?: string;
  readonly scratchDir: string;
}

export interface SandboxReadEntry {
  readonly path: string;
  readonly kind: 'file' | 'tree';
  readonly category: 'input' | 'runtime';
  readonly reason: string;
}

export interface SandboxServiceEntry {
  readonly name: string;
  readonly reason: string;
}

export interface SandboxChildView {
  readonly platform: NodeJS.Platform;
  readonly programPath: string;
  readonly reads: readonly SandboxReadEntry[];
  readonly scratchDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly machServices: readonly SandboxServiceEntry[];
}

export interface SandboxCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly backend: SandboxBackend;
}

export interface SandboxProbeContext {
  readonly scratch: OwnedDir;
  readonly bwrapBin: string | null;
}

type SandboxWrapper = (view: SandboxChildView, args: readonly string[]) => SandboxCommand;

export type SandboxResolution =
  | {
      readonly ok: true;
      readonly backend: SandboxBackend;
      readonly platform: NodeJS.Platform;
      readonly wrap: SandboxWrapper;
    }
  | { readonly ok: false; readonly reason: string };

export type SandboxProbe = (
  platform: NodeJS.Platform,
  ctx?: SandboxProbeContext,
) => SandboxResolution;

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

const rt = (path: string, kind: 'file' | 'tree', reason: string): SandboxReadEntry => ({
  path,
  kind,
  category: 'runtime',
  reason,
});

// Empirically verified on macOS (xanthos): start with only the executable and add a row only when
// starting Bun or ffmpeg fails without it. No user-data or service-data trees; no /dev/fd grant.
export const DARWIN_RUNTIME_READS: readonly SandboxReadEntry[] = [
  rt('/', 'file', 'dyld and Bun abort with SIGABRT on startup without opening root directory'),
  rt('/opt/homebrew/Cellar', 'tree', 'Homebrew ffmpeg aborts (dyld libavdevice) without Cellar'),
  rt('/usr/local/Cellar', 'tree', 'Intel Homebrew ffmpeg shared libraries'),
];

// Found by test starting from empty: neither Bun nor ffmpeg requires any Mach service on macOS.
export const DARWIN_MACH_SERVICES: readonly SandboxServiceEntry[] = [];

// Linux bubblewrap runtime reads (built from Linux bundle trace; unproven on macOS xanthos).
export const LINUX_RUNTIME_READS: readonly SandboxReadEntry[] = [
  rt('/usr/lib', 'tree', 'system shared libraries for Bun and ffmpeg'),
  rt('/lib', 'tree', 'ELF dynamic linker and base shared libraries'),
  rt('/lib64', 'tree', '64-bit ELF dynamic linker'),
  rt('/usr/lib64', 'tree', '64-bit system shared libraries'),
  rt('/etc/ld.so.cache', 'file', 'ELF dynamic linker cache'),
  rt('/etc/alternatives', 'tree', 'Debian/Ubuntu shared-library symlinks for ffmpeg'),
  rt('/usr/share/poppler', 'tree', 'Poppler CMap and encoding tables for CJK/international PDFs'),
  rt('/usr/share/zoneinfo', 'tree', 'IANA timezone database for runtime startup'),
  rt('/etc/localtime', 'file', 'system timezone file for runtime startup'),
  rt('/sys/devices/system/cpu', 'tree', 'read-only kernel CPU topology for runtime thread pool'),
];

const PROBE_DIR_MODE = 0o700; // number-ok: POSIX owner-only probe directory mode

const BWRAP_BASE =
  '--unshare-all --die-with-parent --new-session --tmpfs / --dev /dev --proc /proc --clearenv'.split(
    ' ',
  );

const PROBE_SCRIPT = [
  "import { readFileSync } from 'node:fs';",
  'const [okPath, sibPath, awayPath] = process.argv.slice(2);',
  "if (readFileSync(okPath, 'utf8') !== 'ok') process.exit(1);",
  'for (const p of [sibPath, awayPath]) {',
  "  try { readFileSync(p, 'utf8'); process.exit(2); } catch {}",
  '}',
].join('\n');

interface BunRuntimeApi {
  build(opts: { entrypoints: string[]; target: 'bun' }): Promise<{
    readonly success: boolean;
    readonly outputs: readonly { arrayBuffer(): Promise<ArrayBuffer> }[];
  }>;
}

export function getBunRuntime(): BunRuntimeApi {
  const bun = (globalThis as { Bun?: BunRuntimeApi }).Bun;
  if (!bun) throw new Error('Bun runtime required');
  return bun;
}

export function safeRealpath(target: string): string {
  assertAbsolutePath(target, 'path');
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function isExecutableFile(target: string): boolean {
  try {
    accessSync(target, constants.X_OK);
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

/** Resolves an absolute executable path once to its real canonical path, or null. */
export function resolveAbsoluteExecutable(target: string): string | null {
  if (!target || !isAbsolute(target)) return null;
  return isExecutableFile(target) ? realpathSync(target) : null;
}

/**
 * Resolves a bare tool name (from a caller-provided searchPath) or an absolute executable path
 * to its real canonical absolute path. Never reads process.env.PATH; refuses relative paths.
 */
export function resolveToolPath(command: string, searchPath: readonly string[]): string | null {
  if (!command) return null;
  if (command.includes('/') || command.includes(sep)) {
    assertAbsolutePath(command, 'executable');
    return resolveAbsoluteExecutable(command);
  }
  for (const dir of searchPath) {
    assertAbsolutePath(dir, 'searchPath entry');
    const candidate = join(dir, command);
    if (isExecutableFile(candidate)) return realpathSync(candidate);
  }
  return null;
}

const FFMPEG_VERSION_PROBE_TIMEOUT_MS = 3_000; // number-ok: bounded local -version probe timeout
const ffmpegMajorVersionCache = new Map<string, number | null>();

/** Probes ffmpeg's major version once per resolved binary path (e.g. 6, 7, 9). */
export function probeFfmpegMajorVersion(ffmpegPath: string): number | null {
  const cached = ffmpegMajorVersionCache.get(ffmpegPath);
  if (cached !== undefined) return cached;
  let major: number | null = null;
  try {
    const res = spawnSync(ffmpegPath, ['-version'], {
      encoding: 'utf8',
      timeout: FFMPEG_VERSION_PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (res.status === 0 && typeof res.stdout === 'string') {
      const m = /ffmpeg version (?:n)?(\d+)\./i.exec(res.stdout);
      if (m) {
        const parsed = Number(m[1]);
        if (Number.isInteger(parsed) && parsed > 0) major = parsed;
      }
    }
  } catch {
    major = null;
  }
  ffmpegMajorVersionCache.set(ffmpegPath, major);
  return major;
}

function escapeSeatbeltPath(target: string): string {
  if (/[\0\r\n]/.test(target)) throw new Error('Unsafe control character in sandbox path');
  return target.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

const DARWIN_BASE =
  '(version 1)\n(deny default)\n(allow signal (target self))\n(allow sysctl-read)\n(allow file-read-metadata)';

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

/** Single source of truth for one child run's view: reads, one scratch, fixed env, and services. */
export function buildChildView(
  platform: NodeJS.Platform,
  programPath: string,
  scope: SandboxFileScope,
): SandboxChildView {
  assertAbsolutePath(programPath, 'Child program path');
  assertAbsolutePath(scope.scratchDir, 'Child scratch path');
  if (scope.inputPath !== undefined) assertAbsolutePath(scope.inputPath, 'Child input path');
  const realProgram = safeRealpath(programPath);
  const scratchDir = safeRealpath(scope.scratchDir);
  const runtimeTable =
    platform === 'darwin' ? DARWIN_RUNTIME_READS : platform === 'linux' ? LINUX_RUNTIME_READS : [];
  const reads: SandboxReadEntry[] = [
    rt(realProgram, 'file', 'child executable file'),
    ...runtimeTable,
  ];
  if (scope.inputPath) {
    reads.push({
      path: safeRealpath(scope.inputPath),
      kind: 'file',
      category: 'input',
      reason: 'single extraction input file',
    });
  }
  return {
    platform,
    programPath: realProgram,
    reads,
    scratchDir,
    env: { HOME: scratchDir, LC_ALL: 'C.UTF-8', TMPDIR: scratchDir },
    machServices: platform === 'darwin' ? DARWIN_MACH_SERVICES : [],
  };
}

/** Builds a macOS Seatbelt deny-default profile strictly from a SandboxChildView. */
export function buildDarwinProfile(view: SandboxChildView): string {
  const readClauses = view.reads.map(
    (r) => `(${r.kind === 'tree' ? 'subpath' : 'literal'} "${escapeSeatbeltPath(r.path)}")`,
  );
  const lines = [
    DARWIN_BASE,
    `(allow process-exec (literal "${escapeSeatbeltPath(view.programPath)}"))`,
  ];
  if (view.machServices.length > 0) {
    const svcs = view.machServices.map((s) => `(global-name "${escapeSeatbeltPath(s.name)}")`);
    lines.push(`(allow mach-lookup ${svcs.join(' ')})`);
  }
  lines.push(
    `(allow file-read-data ${readClauses.join(' ')})`,
    `(allow file-read* file-write* (subpath "${escapeSeatbeltPath(view.scratchDir)}"))`,
  );
  return lines.join('\n');
}

/** Builds a Linux bubblewrap command strictly from a SandboxChildView (unproven on macOS). */
export function buildBwrapCommand(
  view: SandboxChildView,
  args: readonly string[],
  bwrapBin: string,
): SandboxCommand {
  assertAbsolutePath(bwrapBin, 'bwrap path');
  const bwrapArgs = [...BWRAP_BASE];
  for (const [k, v] of Object.entries(view.env)) bwrapArgs.push('--setenv', k, v);
  bwrapArgs.push('--chdir', view.scratchDir);
  const seen = new Set<string>();
  for (const entry of view.reads) {
    if (seen.has(entry.path)) continue;
    seen.add(entry.path);
    const bindFlag =
      entry.category === 'input' || entry.path === view.programPath ? '--ro-bind' : '--ro-bind-try';
    bwrapArgs.push(bindFlag, entry.path, entry.path);
  }
  bwrapArgs.push('--bind', view.scratchDir, view.scratchDir, '--', view.programPath, ...args);
  return { command: bwrapBin, args: bwrapArgs, env: view.env, backend: 'linux-bwrap' };
}

function probeFail(res: ReturnType<typeof spawnSync>): { ok: false; reason: string } {
  const reason =
    res.error?.message || res.stderr?.toString('utf8').trim() || `exit ${String(res.status)}`;
  return { ok: false, reason };
}

// Liveness check that the platform sandbox is alive and denies both a sibling and a second fresh
// folder away from the input, using a generated leaf inside the runner's tagged scratch directory.
function probeFileConfinement(
  platform: NodeJS.Platform,
  wrap: SandboxWrapper,
  scratch: OwnedDir,
): { ok: true } | { ok: false; reason: string } {
  const runtimeBin = resolveAbsoluteExecutable(process.execPath);
  if (!runtimeBin) return { ok: false, reason: 'runtime executable path could not be resolved' };
  return withProbeScratchDir(scratch, (leaf) => {
    const inputDir = join(leaf, 'in');
    const awayDir = join(leaf, 'away');
    const scratchDir = join(leaf, 'run');
    mkdirSync(inputDir, { mode: PROBE_DIR_MODE });
    mkdirSync(awayDir, { mode: PROBE_DIR_MODE });
    mkdirSync(scratchDir, { mode: PROBE_DIR_MODE });
    const inputPath = join(inputDir, 'in.txt');
    const siblingPath = join(inputDir, 'sib.txt');
    const awayPath = join(awayDir, 'away.txt');
    const probeScript = join(scratchDir, 'probe.js');
    writeFileSync(inputPath, 'ok', { encoding: 'utf8', flag: 'wx' });
    writeFileSync(siblingPath, 's', { encoding: 'utf8', flag: 'wx' });
    writeFileSync(awayPath, 'a', { encoding: 'utf8', flag: 'wx' });
    writeFileSync(probeScript, PROBE_SCRIPT, { encoding: 'utf8', flag: 'wx' });
    const view = buildChildView(platform, runtimeBin, { inputPath, scratchDir });
    const wrapped = wrap(view, [probeScript, inputPath, siblingPath, awayPath]);
    const res = spawnSync(wrapped.command, [...wrapped.args], {
      stdio: 'pipe',
      cwd: view.scratchDir,
      env: { ...wrapped.env },
    });
    return !res.error && res.status === 0 ? { ok: true } : probeFail(res);
  });
}

let activeProbeContext: SandboxProbeContext | null = null;

/** Scopes probe context for a synchronous sandbox-probe invocation (supports 1-arg custom probes). */
export function withActiveProbeContext<T>(ctx: SandboxProbeContext, fn: () => T): T {
  const prev = activeProbeContext;
  activeProbeContext = ctx;
  try {
    return fn();
  } finally {
    activeProbeContext = prev;
  }
}

export function resolveFileSandbox(
  platform: NodeJS.Platform = process.platform,
  ctx?: SandboxProbeContext,
): SandboxResolution {
  const effective = ctx ?? activeProbeContext;
  if (platform === 'darwin') {
    if (!effective?.scratch) {
      return {
        ok: false,
        reason: 'macOS file-and-network sandbox unavailable: owned scratch directory required',
      };
    }
    const wrap: SandboxWrapper = (view, args) => ({
      command: '/usr/bin/sandbox-exec',
      args: ['-p', buildDarwinProfile(view), view.programPath, ...args],
      env: view.env,
      backend: 'darwin-sandbox-exec',
    });
    const check = probeFileConfinement('darwin', wrap, effective.scratch);
    return check.ok
      ? { ok: true, backend: 'darwin-sandbox-exec', platform: 'darwin', wrap }
      : { ok: false, reason: `macOS file-and-network sandbox unavailable: ${check.reason}` };
  }
  if (platform === 'linux') {
    const failPrefix = 'Linux file-and-network sandbox unavailable (install bubblewrap)';
    const bwrapBin = effective?.bwrapBin ?? null;
    if (!bwrapBin) return { ok: false, reason: `${failPrefix}: bwrap not found` };
    if (!effective?.scratch) {
      return { ok: false, reason: `${failPrefix}: owned scratch directory required` };
    }
    const wrap: SandboxWrapper = (view, args) => buildBwrapCommand(view, args, bwrapBin);
    const check = probeFileConfinement('linux', wrap, effective.scratch);
    return check.ok
      ? { ok: true, backend: 'linux-bwrap', platform: 'linux', wrap }
      : { ok: false, reason: `${failPrefix}: ${check.reason}` };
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

/** The one place in @olympus/extract that starts a child process for real extraction work. */
export function runSandboxedChild(opts: SandboxedChildOptions): Promise<SandboxedChildResult> {
  if (!opts.sandbox.ok) return failChild(opts.sandbox.reason);
  if (opts.signal?.aborted) return failChild('aborted', true);
  let view: SandboxChildView;
  try {
    view = buildChildView(opts.sandbox.platform, opts.command, opts.scope);
  } catch (err) {
    return failChild(err instanceof Error ? err.message : 'invalid_sandbox_view');
  }
  const wrapped = opts.sandbox.wrap(view, opts.args);
  return new Promise((resolvePromise) => {
    const detached = process.platform !== 'win32';
    const child = spawn(wrapped.command, [...wrapped.args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: view.scratchDir,
      env: { ...wrapped.env },
      detached,
    });
    let settled = false;
    let stalled = false;
    let aborted = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const buffers = ['', ''];

    const killTree = (): void => {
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
    const attach = (stream: NodeJS.ReadableStream, idx: 0 | 1, onLine?: (l: string) => void) => {
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        resetTimer();
        let buf = buffers[idx]! + chunk;
        for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
          onLine?.(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
        buffers[idx] = buf;
      });
    };
    const finish = (code: number | null, sig: NodeJS.Signals | null, spawnErr?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (buffers[0]) opts.onStdoutLine?.(buffers[0]);
      if (buffers[1]) opts.onStderrLine?.(buffers[1]);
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
    attach(child.stdout, 0, opts.onStdoutLine);
    attach(child.stderr, 1, opts.onStderrLine);
    child.stdin.on('error', () => {});
    if (opts.stdinText !== undefined) child.stdin.write(opts.stdinText);
    child.stdin.end();
    child.on('error', (err) => finish(null, null, err.message));
    child.on('close', (code, sig) => finish(code, sig));
  });
}
