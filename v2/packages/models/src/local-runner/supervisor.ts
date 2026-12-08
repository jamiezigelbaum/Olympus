// Local runner supervisor: checksummed artifact fetch, RAM check, on-demand start, idle shutdown, abort/cancel (Plan 11.1).

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { freemem } from 'node:os';
import { createInterface } from 'node:readline';
import {
  DEFAULT_LIMITS, ModelCallError, isModelCallError, type EmbedJobInput, type EmbedJobOutput,
  type Limits, type ModelCallErrorKind, type ModelSpec,
} from '@olympus/memory-core';
import { downloadPinnedArtifact, extractPinnedArtifact, type DownloadProgressEvent } from './downloader.ts';

const bytesToGiB = (bytes: number): number => bytes / 1024 / 1024 / 1024;
const unrefTimer = (t: ReturnType<typeof setTimeout>): void => { if (typeof t === 'object' && 'unref' in t) t.unref(); };
const localErr = (kind: ModelCallErrorKind, spec: ModelSpec, retryable: boolean, msg: string, cause?: unknown): ModelCallError =>
  new ModelCallError(msg, { kind, provider: 'local', model_short_name: spec.short_name, retryable, cause });
const localCancel = (spec: ModelSpec, cause?: unknown): ModelCallError => localErr('cancelled', spec, false, `Model call cancelled (local/${spec.short_name})`, cause);

export interface EmbedRunnerHandle { readonly kind: 'embed-stdio'; embed(input: EmbedJobInput, signal?: AbortSignal, onProgress?: () => void): Promise<EmbedJobOutput>; isAlive(): boolean; stop(): Promise<void>; }
export interface HttpRunnerHandle { readonly kind: 'llama-server'; readonly baseUrl: string; readonly apiKey: string; isAlive(): boolean; stop(): Promise<void>; }
export interface CustomRunnerHandle { readonly kind: string; readonly meta?: Readonly<Record<string, unknown>>; isAlive?(): boolean; stop(): Promise<void>; }
export type RunnerHandle = EmbedRunnerHandle | HttpRunnerHandle | CustomRunnerHandle;
export type RunnerFactory = (spec: ModelSpec, ctx: { readonly limits: Limits; readonly signal?: AbortSignal; readonly modelPath: string | null }) => Promise<RunnerHandle>;

export interface LocalRunnerSupervisorOptions {
  readonly limits?: Limits; readonly getFreeRamBytes?: () => number; readonly runners?: Readonly<Record<string, RunnerFactory>>;
  readonly embedHelperCommand?: readonly string[] | ((spec: ModelSpec, modelPath: string | null) => readonly string[]);
  readonly llamaServerBin?: string; readonly modelsDir?: string; readonly modelPathResolver?: (spec: ModelSpec) => string | null;
  readonly fetchImpl?: typeof fetch; readonly onDownloadProgress?: (event: DownloadProgressEvent) => void; readonly now?: () => number;
}
interface ActiveRunner { readonly spec: ModelSpec; readonly handle: RunnerHandle; inFlight: number; lastUsedAt: number; idleTimer?: ReturnType<typeof setTimeout>; }

const allocateLoopbackPort = (): Promise<number> => new Promise<number>((resolve, reject) => {
  const srv = createServer(); srv.unref(); srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address();
    if (!addr || typeof addr === 'string') { srv.close(() => reject(new Error('Failed to allocate port'))); return; }
    const port = addr.port; srv.close((e) => (e ? reject(e) : resolve(port)));
  });
});

const terminateChild = (child: ChildProcess): Promise<void> =>
  child.exitCode !== null || child.killed ? Promise.resolve() : new Promise<void>((r) => { child.once('exit', () => r()); child.kill('SIGTERM'); });

export function spawnStdioEmbedRunner(command: readonly string[], spec: ModelSpec, connectMs: number, signal?: AbortSignal): Promise<EmbedRunnerHandle> {
  if (signal?.aborted) return Promise.reject(localCancel(spec, signal.reason));
  const [bin, ...args] = command;
  if (!bin) return Promise.reject(localErr('unavailable', spec, false, `No embed helper configured for "${spec.short_name}"`));
  return new Promise<EmbedRunnerHandle>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] }), rl = createInterface({ input: child.stdout! });
    let nextId = 1, ready = false, supportsCancel = false;
    const isAlive = (): boolean => child.exitCode === null && !child.killed;
    const pending = new Map<number, { resolve: (o: EmbedJobOutput) => void; reject: (e: Error) => void; onProgress?: () => void; ids: readonly string[] }>();
    const failAll = (err: Error): void => { for (const p of pending.values()) p.reject(err); pending.clear(); };
    const onStartAbort = (): void => { if (ready) return; clearTimeout(startupTimer); rl.close(); void terminateChild(child); reject(localCancel(spec, signal?.reason)); };
    signal?.addEventListener('abort', onStartAbort, { once: true });
    const startupTimer = setTimeout(() => { if (!ready) { signal?.removeEventListener('abort', onStartAbort); rl.close(); void terminateChild(child); reject(localErr('unavailable', spec, true, `Embed helper startup timed out after ${connectMs}ms`)); } }, connectMs);
    unrefTimer(startupTimer);

    child.on('error', (err) => { clearTimeout(startupTimer); signal?.removeEventListener('abort', onStartAbort); const e = localErr('unavailable', spec, false, `Embed helper failed to start: ${err.message}`, err); if (!ready) reject(e); else failAll(e); });
    child.on('exit', (code) => { clearTimeout(startupTimer); signal?.removeEventListener('abort', onStartAbort); const e = localErr('unavailable', spec, true, `Embed helper exited (code ${String(code)})`); if (!ready) reject(e); else failAll(e); });
    rl.on('line', (line) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      if (!ready) {
        if (msg.ready === true) {
          ready = true; supportsCancel = msg.supports_cancel === true || msg.cancel === true;
          clearTimeout(startupTimer); signal?.removeEventListener('abort', onStartAbort);
          resolve({
            kind: 'embed-stdio', isAlive,
            embed(input: EmbedJobInput, callSig?: AbortSignal, onProgress?: () => void): Promise<EmbedJobOutput> {
              if (callSig?.aborted) return Promise.reject(localCancel(spec, callSig.reason));
              if (!isAlive()) return Promise.reject(localErr('unavailable', spec, true, `Embed helper is no longer running for "${spec.short_name}"`));
              const id = nextId++;
              const payload = {
                id,
                items: input.items.map((i) => ({
                  text: i.text ?? '', ...(i.image_path ? { image: i.image_path } : {}),
                  ...(i.image_bytes ? { image_bytes: Buffer.from(i.image_bytes.buffer, i.image_bytes.byteOffset, i.image_bytes.byteLength).toString('base64') } : {}),
                  ...(i.task ? { task: i.task } : {}),
                })),
              };
              return new Promise<EmbedJobOutput>((res, rej) => {
                const onAbort = (): void => {
                  pending.delete(id);
                  if (supportsCancel && isAlive()) { try { child.stdin!.write(`${JSON.stringify({ cancel: id })}\n`); } catch { void terminateChild(child); } }
                  else { rl.close(); void terminateChild(child); }
                  rej(localCancel(spec, callSig?.reason));
                };
                callSig?.addEventListener('abort', onAbort, { once: true });
                pending.set(id, { ids: input.items.map((i) => i.id), ...(onProgress ? { onProgress } : {}), resolve: (o) => { callSig?.removeEventListener('abort', onAbort); res(o); }, reject: (e) => { callSig?.removeEventListener('abort', onAbort); rej(e); } });
                child.stdin!.write(`${JSON.stringify(payload)}\n`);
              });
            },
            async stop(): Promise<void> { rl.close(); child.stdin?.end(); await terminateChild(child); },
          });
        } else if (typeof msg.fatal === 'string') { clearTimeout(startupTimer); signal?.removeEventListener('abort', onStartAbort); reject(localErr('unavailable', spec, false, `Embed helper fatal error: ${msg.fatal}`)); }
        return;
      }
      if (msg.progress === true || msg.alive === true || msg.heartbeat === true) {
        if (typeof msg.id === 'number') pending.get(msg.id)?.onProgress?.(); else for (const p of pending.values()) p.onProgress?.();
        return;
      }
      const req = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
      if (!req) return;
      pending.delete(msg.id as number);
      if (typeof msg.error === 'string') { req.reject(localErr('provider_error', spec, false, msg.error)); return; }
      if (typeof msg.vectors !== 'string' || typeof msg.dimension !== 'number' || msg.dimension <= 0) { req.reject(localErr('bad_output', spec, false, 'Embed helper returned malformed vector response')); return; }
      req.onProgress?.();
      const raw = Buffer.from(msg.vectors, 'base64'), dim = msg.dimension, stride = dim * Float32Array.BYTES_PER_ELEMENT;
      req.resolve({ vectors: req.ids.map((id, idx) => ({ id, vector: new Float32Array(new Uint8Array(raw.subarray(idx * stride, (idx + 1) * stride)).buffer), dim })) });
    });
  });
}

async function spawnLlamaServer(bin: string, modelPath: string, spec: ModelSpec, connectMs: number, signal?: AbortSignal): Promise<HttpRunnerHandle> {
  if (signal?.aborted) throw localCancel(spec, signal.reason);
  const port = await allocateLoopbackPort(), apiKey = randomUUID().replace(/-/g, '');
  const args = ['--host', '127.0.0.1', '--port', String(port), '--model', modelPath, '--api-key', apiKey, ...(spec.context_window ? ['--ctx-size', String(spec.context_window)] : [])];
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const baseUrl = `http://127.0.0.1:${port}/v1`, healthUrl = `http://127.0.0.1:${port}/health`, deadline = Date.now() + connectMs, pollMs = Math.max(1, Math.floor(connectMs / 100));
  while (Date.now() < deadline) {
    if (signal?.aborted) { await terminateChild(child); throw localCancel(spec, signal.reason); }
    if (child.exitCode !== null) throw localErr('unavailable', spec, false, `llama-server exited during startup (code ${child.exitCode})`);
    try { if ((await fetch(healthUrl, { signal })).status === 200) return { kind: 'llama-server', baseUrl, apiKey, isAlive: () => child.exitCode === null && !child.killed, stop: () => terminateChild(child) }; } catch { /* starting */ }
    await new Promise<void>((r) => { const t = setTimeout(r, pollMs); unrefTimer(t); });
  }
  await terminateChild(child);
  throw localErr('unavailable', spec, true, `llama-server did not become healthy within ${connectMs}ms`);
}

export class LocalRunnerSupervisor {
  private readonly limits: Limits; private readonly getFreeRamBytes: () => number;
  private readonly factories = new Map<string, RunnerFactory>(); private readonly active = new Map<string, ActiveRunner>();
  private readonly modelsDir?: string; private readonly modelPathResolver?: (spec: ModelSpec) => string | null;
  private readonly fetchImpl?: typeof fetch; private readonly onDownloadProgress?: (event: DownloadProgressEvent) => void;
  private readonly now: () => number;

  constructor(options: LocalRunnerSupervisorOptions = {}) {
    this.limits = options.limits ?? DEFAULT_LIMITS; this.getFreeRamBytes = options.getFreeRamBytes ?? freemem;
    this.modelsDir = options.modelsDir; this.modelPathResolver = options.modelPathResolver;
    this.fetchImpl = options.fetchImpl; this.onDownloadProgress = options.onDownloadProgress; this.now = options.now ?? Date.now;
    this.factories.set('embed-stdio', (spec, ctx) => {
      const cfg = options.embedHelperCommand;
      const base = typeof cfg === 'function' ? cfg(spec, ctx.modelPath) : (cfg ?? []);
      const cmd = typeof cfg === 'function' || !ctx.modelPath || base.length === 0 ? base : [...base, '--model', ctx.modelPath];
      return spawnStdioEmbedRunner(cmd, spec, ctx.limits.MODEL_CONNECT_TIMEOUT_MS, ctx.signal);
    });
    this.factories.set('llama-server', async (spec, ctx) => {
      if (!options.llamaServerBin || !ctx.modelPath) throw localErr('unavailable', spec, false, `Local llama-server binary or model not installed for "${spec.short_name}"`);
      return spawnLlamaServer(options.llamaServerBin, ctx.modelPath, spec, ctx.limits.MODEL_CONNECT_TIMEOUT_MS, ctx.signal);
    });
    if (options.runners) for (const [k, f] of Object.entries(options.runners)) this.factories.set(k, f);
  }

  /** Extension point for Milestone 2 runners (whisper, reranker, litert-chat). */
  registerRunner(kind: string, factory: RunnerFactory): void { this.factories.set(kind, factory); }
  runnerKindFor(spec: ModelSpec): string { const r = spec.quirks?.runner; return typeof r === 'string' && r.trim() ? r.trim() : 'llama-server'; }
  isRunning(spec: ModelSpec): boolean { const e = this.active.get(spec.short_name); return e !== undefined && (e.handle.isAlive ? e.handle.isAlive() : true); }

  checkAvailability(spec: ModelSpec): { readonly available: boolean; readonly reason?: string } {
    const kind = this.runnerKindFor(spec);
    if (!this.factories.has(kind)) return { available: false, reason: `Local runner "${kind}" is not available yet` };
    const minRamGb = spec.min_ram_gb ?? 0;
    if (minRamGb > 0) {
      const freeGb = bytesToGiB(this.getFreeRamBytes());
      if (freeGb < minRamGb) return { available: false, reason: `Insufficient free RAM for ${spec.short_name}: need ${minRamGb} GB, only ${freeGb.toFixed(1)} GB free` };
    }
    return { available: true };
  }

  private async ensureModelPath(spec: ModelSpec, signal?: AbortSignal): Promise<string | null> {
    const artifact = extractPinnedArtifact(spec);
    if (artifact && this.modelsDir) {
      try { return await downloadPinnedArtifact(artifact, { spec, destDir: this.modelsDir, signal, onProgress: this.onDownloadProgress, fetchImpl: this.fetchImpl, limits: this.limits }); }
      catch (err) { if (signal?.aborted) throw localCancel(spec, signal.reason); throw localErr('unavailable', spec, true, `Failed to fetch pinned artifact for "${spec.short_name}": ${err instanceof Error ? err.message : String(err)}`, err); }
    }
    return this.modelPathResolver ? this.modelPathResolver(spec) : null;
  }

  async withRunner<T>(spec: ModelSpec, signal: AbortSignal | undefined, fn: (h: RunnerHandle) => Promise<T>): Promise<T> {
    if (signal?.aborted) throw localCancel(spec, signal.reason);
    let entry = this.active.get(spec.short_name);
    if (entry && entry.handle.isAlive && !entry.handle.isAlive()) { if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer); this.active.delete(spec.short_name); entry = undefined; }
    if (!entry) {
      const check = this.checkAvailability(spec);
      if (!check.available) throw localErr('unavailable', spec, false, check.reason ?? `Local runner unavailable for "${spec.short_name}"`);
      const modelPath = await this.ensureModelPath(spec, signal);
      try { entry = { spec, handle: await this.factories.get(this.runnerKindFor(spec))!(spec, { limits: this.limits, signal, modelPath }), inFlight: 0, lastUsedAt: this.now() }; }
      catch (err) { if (signal?.aborted) throw localCancel(spec, signal.reason); if (isModelCallError(err)) throw err; throw localErr('unavailable', spec, true, `Failed to start local runner for "${spec.short_name}": ${err instanceof Error ? err.message : String(err)}`, err); }
      this.active.set(spec.short_name, entry);
    }
    if (entry.idleTimer !== undefined) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    entry.inFlight += 1; entry.lastUsedAt = this.now();
    try { return await fn(entry.handle); }
    finally {
      entry.inFlight -= 1; entry.lastUsedAt = this.now();
      if (entry.inFlight === 0 && this.active.get(spec.short_name) === entry) {
        entry.idleTimer = setTimeout(() => { if (entry!.inFlight === 0 && this.active.get(spec.short_name) === entry) void this.stop(spec); }, this.limits.LOCAL_MODEL_IDLE_SHUTDOWN_MS);
        unrefTimer(entry.idleTimer);
      }
    }
  }

  async stop(spec: ModelSpec): Promise<void> {
    const entry = this.active.get(spec.short_name);
    if (!entry) return;
    this.active.delete(spec.short_name);
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    await entry.handle.stop();
  }

  async stopAll(): Promise<void> { await Promise.all([...this.active.values()].map((e) => this.stop(e.spec))); }
}
