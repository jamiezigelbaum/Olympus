// P9 pre-screen media exception (Plan P9): only `transcribe` and `see` may meet unscreened media without a text layer.
// The router runs the configured job model with media plus one fixed instruction (no metadata); output enters only ExtractResult.text.
// No-network child-process Extractor runner (Plan 3.2, 4.2, R37, P14): silence-only stall kill and size checks.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import type { ExtractRequest, ExtractResult, Extractor, Limits, ModelRouter, PreparedMediaInfo, RecordExtractResultInput } from '@olympus/memory-core';

export type SandboxBackend = 'darwin-sandbox-exec' | 'linux-unshare' | 'linux-systemd-run' | 'custom';
export interface SandboxCommand { readonly command: string; readonly args: readonly string[]; readonly backend: SandboxBackend; readonly cleanup?: () => void; }
export type SandboxResolution =
  | { readonly ok: true; readonly backend: SandboxBackend; readonly wrap: (cmd: string, args: readonly string[]) => SandboxCommand }
  | { readonly ok: false; readonly reason: string };
export type SandboxProbe = (platform: NodeJS.Platform) => SandboxResolution;
export interface ReaderContext { readonly onProgress: () => void; }
export type ReaderFn = (req: Omit<ExtractRequest, 'signal'>, ctx: ReaderContext) => Promise<ExtractResult> | ExtractResult;
export type ReaderHandler = ReaderFn | Extractor;
export interface RegisteredReader {
  readonly name: string; readonly supportedMimeTypes: readonly string[];
  readonly supports?: (mimeType: string, filename?: string) => boolean; readonly modulePath: string; readonly exportName?: string;
}
export interface ExtractRunnerOptions {
  readonly name?: string; readonly readers?: readonly RegisteredReader[];
  readonly limits?: Partial<Pick<Limits, 'EXTRACT_MAX_FILE_BYTES' | 'EXTRACT_CHILD_STALL_MS'>>; readonly sandbox?: SandboxProbe;
}
export interface ExtractRunner extends Extractor { register(reader: RegisteredReader): void; }
export interface SandboxedChildOptions {
  readonly sandbox: SandboxResolution; readonly command: string; readonly args: readonly string[];
  readonly stallMs: number; readonly label: string; readonly stdinText?: string; readonly signal?: AbortSignal;
  readonly onStdoutLine?: (line: string) => void; readonly onStderrLine?: (line: string) => void; readonly onActivity?: () => void;
}
export interface SandboxedChildResult {
  readonly ok: boolean; readonly exitCode: number | null; readonly signal: NodeJS.Signals | null;
  readonly stalled: boolean; readonly aborted: boolean; readonly stderrTail: string; readonly error?: string;
}

export const PRE_SCREEN_ALLOWED_JOBS = ['transcribe', 'see'] as const;
export type PreScreenMediaJob = (typeof PRE_SCREEN_ALLOWED_JOBS)[number];
export const PRE_SCREEN_SEE_INSTRUCTION = 'Transcribe all visible text verbatim and describe the image factually.';
export type PreScreenMediaCall =
  | { readonly job: 'transcribe'; readonly audio_path: string; readonly mime_type: string; readonly hasTextLayer: false; readonly signal?: AbortSignal; readonly priority?: 'interactive' | 'background' }
  | { readonly job: 'see'; readonly image_path?: string; readonly image_bytes?: Uint8Array; readonly mime_type: string; readonly hasTextLayer: false; readonly scannedPage?: boolean; readonly signal?: AbortSignal; readonly priority?: 'interactive' | 'background' };
export interface PreScreenMediaOutput { readonly text: string; readonly model_used: string; }

const MACOS_PROFILE = '(version 1) (allow default) (deny network*)', CHILD_FLAG = '--olympus-extract-child', IPC_PREFIX = '\u001eOLYMPUS_EXTRACT:';
let systemdUnitSeq = 0;

export const normalizeMime = (mime: string): string => (mime.split(';')[0] ?? '').trim().toLowerCase();
export const isTextlessMediaMime = (job: PreScreenMediaJob, mimeType: string, scannedPage = false): boolean => {
  const norm = normalizeMime(mimeType);
  return job === 'transcribe' ? norm.startsWith('audio/') : norm.startsWith('image/') || (norm === 'application/pdf' && scannedPage);
};

/** Single P9 pre-screen gate: allows only transcribe/see on textless media, no metadata, no trust-kind checks. */
export async function runPreScreenMediaModel(models: Pick<ModelRouter, 'run'>, call: PreScreenMediaCall, maxFileBytes: number = DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES): Promise<PreScreenMediaOutput> {
  if (!PRE_SCREEN_ALLOWED_JOBS.includes(call.job)) throw new Error(`P9 pre-screen exception allows only transcribe and see, refused "${String(call.job)}"`);
  if (call.hasTextLayer !== false) throw new Error('P9 pre-screen exception refuses files with a text layer; text must reach the secret screen first');
  const normMime = normalizeMime(call.mime_type);
  if (!isTextlessMediaMime(call.job, normMime, call.job === 'see' && Boolean(call.scannedPage))) throw new Error(`P9 pre-screen exception refuses MIME "${call.mime_type}" for job "${call.job}"`);
  const opts = { ...(call.signal ? { signal: call.signal } : {}), ...(call.priority ? { priority: call.priority } : {}) };
  if (call.job === 'transcribe') {
    const res = await models.run('transcribe', { audio_path: call.audio_path, mime_type: normMime }, opts);
    return { text: res.output.text.trim(), model_used: res.model_short_name };
  }
  let imageBytes = call.image_bytes;
  if (!imageBytes) {
    if (!call.image_path) throw new Error('Pre-screen see call requires image_bytes or image_path');
    const st = await stat(call.image_path);
    if (!st.isFile()) throw new Error(`Pre-screen media path is not a regular file: ${call.image_path}`);
    if (st.size > maxFileBytes) throw new Error(`Pre-screen media exceeds EXTRACT_MAX_FILE_BYTES (${st.size} > ${maxFileBytes})`);
    imageBytes = new Uint8Array(await readFile(call.image_path));
  } else if (imageBytes.byteLength > maxFileBytes) throw new Error(`Pre-screen media exceeds EXTRACT_MAX_FILE_BYTES (${imageBytes.byteLength} > ${maxFileBytes})`);
  const res = await models.run('see', { image_bytes: imageBytes, mime_type: normMime, prompt: PRE_SCREEN_SEE_INSTRUCTION }, opts);
  const text = res.output.text.trim() || [res.output.extracted_text?.trim(), res.output.description?.trim()].filter(Boolean).join('\n');
  return { text, model_used: res.model_short_name };
}

/** Maps ExtractResult into Store.recordExtractResult input: unscreened text enters body_text only, never chunks. */
export function toRecordExtractResultInput(itemId: string, result: ExtractResult): RecordExtractResultInput {
  if (result.status === 'ready') return { item_id: itemId, extract_status: 'ready', body_text: result.text, body_hash: createHash('sha256').update(result.text, 'utf8').digest('hex'), extract_partial: result.partial, extract_model: result.model_used ?? null, extract_error: result.partial_reason ?? null };
  return { item_id: itemId, extract_status: result.status, body_text: null, body_hash: null, extract_partial: false, extract_model: null, extract_error: result.status === 'skipped' ? result.reason : result.error };
}
export async function readStdinJson<T>(): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
}
export const writeStdoutLine = (line: string): Promise<void> => new Promise((res, rej) => { process.stdout.write(`${line}\n`, (err) => (err ? rej(err) : res())); });

function probeBinary(cmd: string, args: readonly string[]): { ok: true } | { ok: false; reason: string } {
  const res = spawnSync(cmd, [...args], { stdio: 'pipe' });
  return !res.error && res.status === 0 ? { ok: true } : { ok: false, reason: res.error?.message || res.stderr?.toString('utf8').trim() || `exit ${String(res.status)}` };
}

/** Builds a systemd-run transient service command whose cleanup kills the service cgroup directly. */
export function buildSystemdRunCommand(cmd: string, args: readonly string[], userMode: boolean, killUnit?: (unit: string, isUser: boolean) => void): SandboxCommand {
  systemdUnitSeq += 1;
  const unit = `olympus-extract-${process.pid}-${systemdUnitSeq}.service`, scope = userMode ? ['--user'] : [];
  const killer = killUnit ?? ((u: string, isUser: boolean) => { spawnSync('systemctl', [...(isUser ? ['--user'] : []), 'kill', '--signal=SIGKILL', '--kill-who=all', u], { stdio: 'ignore' }); });
  return { command: 'systemd-run', backend: 'linux-systemd-run', cleanup: () => killer(unit, userMode), args: [...scope, '--unit', unit, '--pipe', '--wait', '--collect', '-p', 'PrivateNetwork=yes', '-p', 'KillMode=control-group', '--', cmd, ...args] };
}

export function resolveNoNetworkSandbox(platform: NodeJS.Platform = process.platform): SandboxResolution {
  if (platform === 'darwin') {
    const cmd = '/usr/bin/sandbox-exec', check = probeBinary(cmd, ['-p', MACOS_PROFILE, 'true']);
    if (!check.ok) return { ok: false, reason: `macOS no-network sandbox (${cmd}) unavailable: ${check.reason}` };
    return { ok: true, backend: 'darwin-sandbox-exec', wrap: (t, a) => ({ command: cmd, args: ['-p', MACOS_PROFILE, t, ...a], backend: 'darwin-sandbox-exec' }) };
  }
  if (platform === 'linux') {
    const failures: string[] = [];
    for (const [label, prefix] of [['unshare -n', ['-n', '--']], ['unshare -U -r -n', ['-U', '-r', '-n', '--']]] as const) {
      const check = probeBinary('unshare', [...prefix, 'true']);
      if (check.ok) return { ok: true, backend: 'linux-unshare', wrap: (t, a) => ({ command: 'unshare', args: [...prefix, t, ...a], backend: 'linux-unshare' }) };
      failures.push(`${label}: ${check.reason}`);
    }
    const ctlCheck = probeBinary('systemctl', ['--version']);
    for (const [label, userMode] of [['systemd-run', false], ['systemd-run --user', true]] as const) {
      if (!ctlCheck.ok) { failures.push(`${label}: systemctl unavailable (${ctlCheck.reason})`); continue; }
      const probe = buildSystemdRunCommand('true', [], userMode), check = probeBinary(probe.command, probe.args);
      if (check.ok) return { ok: true, backend: 'linux-systemd-run', wrap: (t, a) => buildSystemdRunCommand(t, a, userMode) };
      failures.push(`${label}: ${check.reason}`);
    }
    return { ok: false, reason: `Linux no-network sandbox unavailable (${failures.join('; ')})` };
  }
  return { ok: false, reason: `No no-network sandbox supported on platform "${platform}"` };
}

/** Validates regular-file existence and EXTRACT_MAX_FILE_BYTES before launching work. */
export async function validateExtractInput(req: ExtractRequest, maxFileBytes: number): Promise<{ readonly ok: true; readonly sizeBytes: number } | { readonly ok: false; readonly result: ExtractResult }> {
  if (req.size_bytes > maxFileBytes) return { ok: false, result: { status: 'skipped', reason: `File exceeds EXTRACT_MAX_FILE_BYTES (${req.size_bytes} > ${maxFileBytes})` } };
  try {
    const st = await stat(req.file_path);
    if (!st.isFile()) return { ok: false, result: { status: 'failed', error: `Input path is not a regular file: ${req.file_path}`, retryable: false } };
    if (st.size > maxFileBytes) return { ok: false, result: { status: 'skipped', reason: `File exceeds EXTRACT_MAX_FILE_BYTES (${st.size} > ${maxFileBytes})` } };
    return { ok: true, sizeBytes: st.size };
  } catch (err) { return { ok: false, result: { status: 'failed', error: `Cannot stat input file: ${err instanceof Error ? err.message : String(err)}`, retryable: false } }; }
}

export function runSandboxedChild(opts: SandboxedChildOptions): Promise<SandboxedChildResult> {
  if (!opts.sandbox.ok) return Promise.resolve({ ok: false, exitCode: null, signal: null, stalled: false, aborted: false, stderrTail: '', error: opts.sandbox.reason });
  if (opts.signal?.aborted) return Promise.resolve({ ok: false, exitCode: null, signal: null, stalled: false, aborted: true, stderrTail: '', error: `Aborted before starting ${opts.label}` });
  const wrapped = opts.sandbox.wrap(opts.command, opts.args);
  return new Promise((resolvePromise) => {
    const detached = process.platform !== 'win32';
    const child = spawn(wrapped.command, [...wrapped.args], { stdio: ['pipe', 'pipe', 'pipe'], detached });
    let settled = false, stalled = false, aborted = false, stdoutBuf = '', stderrBuf = '', lastStderrLine = '';
    let timer: ReturnType<typeof setTimeout> | null = null;
    const killTree = (): void => {
      try { wrapped.cleanup?.(); } catch { /* best-effort sandbox unit cleanup */ }
      try { if (detached && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
      catch { try { child.kill('SIGKILL'); } catch { /* already exited */ } }
    };
    const clearTimer = (): void => { if (timer !== null) { clearTimeout(timer); timer = null; } };
    const resetTimer = (): void => { clearTimer(); timer = setTimeout(() => { stalled = true; killTree(); }, opts.stallMs); timer.unref?.(); };
    const onAbort = (): void => { aborted = true; killTree(); };
    const feed = (buf: string, onLine?: (l: string) => void, trackErr = false): string => {
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (trackErr && line.trim()) lastStderrLine = line.trim();
        onLine?.(line);
      }
      return buf;
    };
    const finish = (exitCode: number | null, sig: NodeJS.Signals | null, spawnErr?: string): void => {
      if (settled) return;
      settled = true; clearTimer(); opts.signal?.removeEventListener('abort', onAbort);
      if (stdoutBuf.length > 0) { opts.onStdoutLine?.(stdoutBuf); stdoutBuf = ''; }
      if (stderrBuf.length > 0) { if (stderrBuf.trim()) lastStderrLine = stderrBuf.trim(); opts.onStderrLine?.(stderrBuf); stderrBuf = ''; }
      resolvePromise({ ok: !spawnErr && !stalled && !aborted && exitCode === 0, exitCode, signal: sig, stalled, aborted, stderrTail: lastStderrLine, error: spawnErr });
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    resetTimer();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { resetTimer(); opts.onActivity?.(); stdoutBuf = feed(stdoutBuf + chunk, opts.onStdoutLine); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { resetTimer(); opts.onActivity?.(); stderrBuf = feed(stderrBuf + chunk, opts.onStderrLine, true); });
    child.stdin.on('error', () => { /* ignore EPIPE if child exited early */ });
    if (opts.stdinText !== undefined) child.stdin.write(opts.stdinText);
    child.stdin.end();
    child.on('error', (err) => finish(null, null, err.message));
    child.on('close', (code, sig) => finish(code, sig));
  });
}

const mimeMatches = (pattern: string, mime: string): boolean => {
  const p = normalizeMime(pattern), m = normalizeMime(mime);
  return p === '*/*' || p === m || (p.endsWith('/*') && m.startsWith(p.slice(0, -1)));
};

function normalizeExtractResult(raw: unknown): ExtractResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.status === 'ready' && typeof r.text === 'string') return { status: 'ready', text: r.text, partial: Boolean(r.partial), ...(typeof r.partial_reason === 'string' ? { partial_reason: r.partial_reason } : {}), ...(typeof r.model_used === 'string' || r.model_used === null ? { model_used: r.model_used } : {}), ...(r.prepared_media && typeof r.prepared_media === 'object' ? { prepared_media: r.prepared_media as PreparedMediaInfo } : {}) };
  if (r.status === 'skipped' && typeof r.reason === 'string') return { status: 'skipped', reason: r.reason };
  if (r.status === 'failed' && typeof r.error === 'string') return { status: 'failed', error: r.error, retryable: Boolean(r.retryable) };
  return null;
}

export function createExtractRunner(options: ExtractRunnerOptions = {}): ExtractRunner {
  const readers: RegisteredReader[] = [...(options.readers ?? [])], probe = options.sandbox ?? resolveNoNetworkSandbox;
  const maxFileBytes = options.limits?.EXTRACT_MAX_FILE_BYTES ?? DEFAULT_LIMITS.EXTRACT_MAX_FILE_BYTES, stallMs = options.limits?.EXTRACT_CHILD_STALL_MS ?? DEFAULT_LIMITS.EXTRACT_CHILD_STALL_MS;
  let cachedSandbox: SandboxResolution | null = null;
  const getSandbox = (): SandboxResolution => (cachedSandbox ??= probe(process.platform));
  const findReader = (mimeType: string, filename?: string): RegisteredReader | undefined => readers.find((r) => (r.supports ? r.supports(mimeType, filename) : r.supportedMimeTypes.some((p) => mimeMatches(p, mimeType))));

  return {
    name: options.name ?? 'extract-runner',
    get supportedMimeTypes(): readonly string[] { return [...new Set(readers.flatMap((r) => r.supportedMimeTypes))]; },
    register(reader: RegisteredReader): void { readers.push(reader); },
    supports(mimeType: string, filename?: string): boolean { return findReader(mimeType, filename) !== undefined; },
    async extract(req: ExtractRequest): Promise<ExtractResult> {
      if (req.signal?.aborted) return { status: 'failed', error: 'Extraction aborted before start', retryable: true };
      const reader = findReader(req.mime_type, req.filename);
      if (!reader) return { status: 'skipped', reason: `No reader registered for MIME type "${req.mime_type}"` };
      const checked = await validateExtractInput(req, maxFileBytes);
      if (!checked.ok) return checked.result;
      const sandbox = getSandbox();
      if (!sandbox.ok) return { status: 'failed', error: sandbox.reason, retryable: false };
      const box: { result: ExtractResult | null } = { result: null };
      const payload = JSON.stringify({ exportName: reader.exportName ?? 'default', req: { item_id: req.item_id, file_path: req.file_path, mime_type: req.mime_type, filename: req.filename, size_bytes: checked.sizeBytes } });
      const childRes = await runSandboxedChild({
        sandbox, command: process.execPath, args: [resolve(reader.modulePath), CHILD_FLAG], stallMs,
        label: `extractor "${reader.name}"`, stdinText: `${payload}\n`, signal: req.signal,
        onStdoutLine: (line) => { if (!line.startsWith(IPC_PREFIX)) return; try { const m = JSON.parse(line.slice(IPC_PREFIX.length)) as { type?: string; result?: unknown }; if (m.type === 'result') box.result = normalizeExtractResult(m.result); } catch { /* ignore */ } },
      });
      if (childRes.aborted) return { status: 'failed', error: `Extraction aborted while running "${reader.name}"`, retryable: true };
      if (childRes.stalled) return { status: 'failed', error: `Extractor child "${reader.name}" stalled after ${stallMs}ms of silence`, retryable: true };
      if (childRes.ok && box.result !== null) return box.result;
      const detail = childRes.error || childRes.stderrTail || (childRes.signal ? `signal ${childRes.signal}` : `exit ${String(childRes.exitCode)}`);
      return { status: 'failed', error: `Extractor child "${reader.name}" failed: ${detail}`, retryable: childRes.signal !== null };
    },
  };
}

/** Child-side IPC entrypoint called at the bottom of a reader module (avoids dynamic import). */
export function runReaderChildIfMain(moduleUrl: string, handlers: ReaderHandler | Readonly<Record<string, ReaderHandler>>): void {
  if (!process.argv[1] || resolve(process.argv[1]) !== resolve(fileURLToPath(moduleUrl)) || !process.argv.includes(CHILD_FLAG)) return;
  (async () => {
    const { exportName, req } = await readStdinJson<{ exportName: string; req: Omit<ExtractRequest, 'signal'> }>();
    const target = typeof handlers === 'function' || ('extract' in handlers && typeof handlers.extract === 'function')
      ? handlers : (handlers as Readonly<Record<string, ReaderHandler>>)[exportName];
    const ctx: ReaderContext = { onProgress: () => { process.stdout.write(`${IPC_PREFIX}{"type":"progress"}\n`); } };
    ctx.onProgress();
    const result = typeof target === 'function' ? await target(req, ctx)
      : target && typeof target === 'object' && typeof target.extract === 'function' ? await (target as { extract: ReaderFn }).extract(req, ctx)
      : (() => { throw new Error(`Reader export "${exportName}" is neither a function nor an Extractor`); })();
    await writeStdoutLine(`${IPC_PREFIX}${JSON.stringify({ type: 'result', result })}`);
  })().catch((err) => { process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`); process.exit(1); });
}
