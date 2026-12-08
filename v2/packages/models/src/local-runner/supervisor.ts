// Local runner supervisor: RAM check, on-demand start, idle shutdown, M1 embed-stdio + llama-server (Plan 11.1).

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { freemem } from 'node:os';
import { createInterface } from 'node:readline';
import { DEFAULT_LIMITS, type EmbedJobInput, type EmbedJobOutput, type Limits, type ModelSpec } from '@olympus/memory-core';
import { callError, cancelledError } from '../errors.ts';

const BYTES_PER_GIB = 1024 * 1024 * 1024;
const unrefTimer = (t: ReturnType<typeof setTimeout>): void => { if (typeof t === 'object' && 'unref' in t) t.unref(); };

export interface EmbedRunnerHandle { readonly kind: 'embed-stdio'; embed(input: EmbedJobInput, signal?: AbortSignal): Promise<EmbedJobOutput>; stop(): Promise<void>; }
export interface HttpRunnerHandle { readonly kind: 'llama-server'; readonly baseUrl: string; readonly apiKey: string; stop(): Promise<void>; }
export interface CustomRunnerHandle { readonly kind: string; readonly meta?: Readonly<Record<string, unknown>>; stop(): Promise<void>; }
export type RunnerHandle = EmbedRunnerHandle | HttpRunnerHandle | CustomRunnerHandle;
export type RunnerFactory = (spec: ModelSpec, ctx: { readonly limits: Limits; readonly signal?: AbortSignal }) => Promise<RunnerHandle>;

export interface LocalRunnerSupervisorOptions {
  readonly limits?: Limits; readonly getFreeRamBytes?: () => number;
  readonly runners?: Readonly<Record<string, RunnerFactory>>; readonly embedHelperCommand?: readonly string[];
  readonly llamaServerBin?: string; readonly modelPathResolver?: (spec: ModelSpec) => string | null; readonly now?: () => number;
}
interface ActiveRunner { readonly handle: RunnerHandle; inFlight: number; lastUsedAt: number; idleTimer?: ReturnType<typeof setTimeout>; }

const allocateLoopbackPort = (): Promise<number> => new Promise<number>((resolve, reject) => {
  const srv = createServer();
  srv.unref();
  srv.on('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address();
    if (!addr || typeof addr === 'string') { srv.close(() => reject(new Error('Failed to allocate port'))); return; }
    const port = addr.port;
    srv.close((e) => (e ? reject(e) : resolve(port)));
  });
});

const terminateChild = (child: ChildProcess): Promise<void> =>
  child.exitCode !== null || child.killed ? Promise.resolve() : new Promise<void>((r) => { child.once('exit', () => r()); child.kill('SIGTERM'); });

export function spawnStdioEmbedRunner(command: readonly string[], spec: ModelSpec, connectMs: number, signal?: AbortSignal): Promise<EmbedRunnerHandle> {
  if (signal?.aborted) return Promise.reject(cancelledError('local', spec.short_name, signal.reason));
  const [bin, ...args] = command;
  if (!bin) return Promise.reject(callError('unavailable', 'local', spec.short_name, false, `No embed helper configured for "${spec.short_name}"`));
  return new Promise<EmbedRunnerHandle>((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const rl = createInterface({ input: child.stdout! });
    let nextId = 1, ready = false;
    const pending = new Map<number, { resolve: (o: EmbedJobOutput) => void; reject: (e: Error) => void; ids: readonly string[] }>();
    const failAll = (err: Error): void => { for (const p of pending.values()) p.reject(err); pending.clear(); };
    const startupTimer = setTimeout(() => { if (!ready) { void terminateChild(child); reject(callError('stalled', 'local', spec.short_name, true, `Embed helper startup timed out after ${connectMs}ms`)); } }, connectMs);
    unrefTimer(startupTimer);

    child.on('error', (err) => { clearTimeout(startupTimer); const e = callError('unavailable', 'local', spec.short_name, false, `Embed helper failed to start: ${err.message}`, err); if (!ready) reject(e); else failAll(e); });
    child.on('exit', (code) => { clearTimeout(startupTimer); const e = callError('unavailable', 'local', spec.short_name, true, `Embed helper exited (code ${String(code)})`); if (!ready) reject(e); else failAll(e); });
    rl.on('line', (line) => {
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      if (!ready) {
        if (msg.ready === true) {
          ready = true;
          clearTimeout(startupTimer);
          resolve({
            kind: 'embed-stdio',
            embed(input: EmbedJobInput, callSig?: AbortSignal): Promise<EmbedJobOutput> {
              if (callSig?.aborted) return Promise.reject(cancelledError('local', spec.short_name, callSig.reason));
              const id = nextId++;
              const payload = { id, items: input.items.map((i) => ({ text: i.text ?? '', ...(i.image_path ? { image: i.image_path } : {}), ...(i.task ? { task: i.task } : {}) })) };
              return new Promise<EmbedJobOutput>((res, rej) => {
                const onAbort = (): void => { pending.delete(id); rej(cancelledError('local', spec.short_name, callSig?.reason)); };
                callSig?.addEventListener('abort', onAbort, { once: true });
                pending.set(id, { ids: input.items.map((i) => i.id), resolve: (o) => { callSig?.removeEventListener('abort', onAbort); res(o); }, reject: (e) => { callSig?.removeEventListener('abort', onAbort); rej(e); } });
                child.stdin!.write(`${JSON.stringify(payload)}\n`);
              });
            },
            async stop(): Promise<void> { rl.close(); child.stdin?.end(); await terminateChild(child); },
          });
        } else if (typeof msg.fatal === 'string') { clearTimeout(startupTimer); reject(callError('unavailable', 'local', spec.short_name, false, `Embed helper fatal error: ${msg.fatal}`)); }
        return;
      }
      const req = typeof msg.id === 'number' ? pending.get(msg.id) : undefined;
      if (!req) return;
      pending.delete(msg.id as number);
      if (typeof msg.error === 'string') { req.reject(callError('provider_error', 'local', spec.short_name, false, msg.error)); return; }
      if (typeof msg.vectors !== 'string' || typeof msg.dimension !== 'number' || msg.dimension <= 0) { req.reject(callError('bad_output', 'local', spec.short_name, false, 'Embed helper returned malformed vector response')); return; }
      const raw = Buffer.from(msg.vectors, 'base64'), dim = msg.dimension, stride = dim * Float32Array.BYTES_PER_ELEMENT;
      req.resolve({ vectors: req.ids.map((id, idx) => ({ id, vector: new Float32Array(new Uint8Array(raw.subarray(idx * stride, (idx + 1) * stride)).buffer), dim })) });
    });
  });
}

async function spawnLlamaServer(bin: string, modelPath: string, spec: ModelSpec, connectMs: number, signal?: AbortSignal): Promise<HttpRunnerHandle> {
  if (signal?.aborted) throw cancelledError('local', spec.short_name, signal.reason);
  const port = await allocateLoopbackPort(), apiKey = randomUUID().replace(/-/g, '');
  const args = ['--host', '127.0.0.1', '--port', String(port), '--model', modelPath, '--api-key', apiKey, ...(spec.context_window ? ['--ctx-size', String(spec.context_window)] : [])];
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const baseUrl = `http://127.0.0.1:${port}/v1`, healthUrl = `http://127.0.0.1:${port}/health`, deadline = Date.now() + connectMs, pollMs = Math.max(1, Math.floor(connectMs / 100));
  while (Date.now() < deadline) {
    if (signal?.aborted) { await terminateChild(child); throw cancelledError('local', spec.short_name, signal.reason); }
    if (child.exitCode !== null) throw callError('unavailable', 'local', spec.short_name, false, `llama-server exited during startup (code ${child.exitCode})`);
    try { if ((await fetch(healthUrl, { signal })).status === 200) return { kind: 'llama-server', baseUrl, apiKey, stop: () => terminateChild(child) }; } catch { /* starting */ }
    await new Promise<void>((r) => { const t = setTimeout(r, pollMs); unrefTimer(t); });
  }
  await terminateChild(child);
  throw callError('stalled', 'local', spec.short_name, true, `llama-server did not become healthy within ${connectMs}ms`);
}

export class LocalRunnerSupervisor {
  private readonly limits: Limits;
  private readonly getFreeRamBytes: () => number;
  private readonly factories = new Map<string, RunnerFactory>();
  private readonly active = new Map<string, ActiveRunner>();
  private readonly now: () => number;

  constructor(options: LocalRunnerSupervisorOptions = {}) {
    this.limits = options.limits ?? DEFAULT_LIMITS;
    this.getFreeRamBytes = options.getFreeRamBytes ?? freemem;
    this.now = options.now ?? Date.now;
    this.factories.set('embed-stdio', (spec, ctx) => spawnStdioEmbedRunner(options.embedHelperCommand ?? [], spec, ctx.limits.MODEL_CONNECT_TIMEOUT_MS, ctx.signal));
    this.factories.set('llama-server', async (spec, ctx) => {
      const modelPath = options.modelPathResolver?.(spec);
      if (!options.llamaServerBin || !modelPath) throw callError('unavailable', 'local', spec.short_name, false, `Local llama-server binary or model not installed for "${spec.short_name}"`);
      return spawnLlamaServer(options.llamaServerBin, modelPath, spec, ctx.limits.MODEL_CONNECT_TIMEOUT_MS, ctx.signal);
    });
    if (options.runners) for (const [k, f] of Object.entries(options.runners)) this.factories.set(k, f);
  }

  /** Extension point for Milestone 2 runners (whisper, reranker, litert-chat). */
  registerRunner(kind: string, factory: RunnerFactory): void { this.factories.set(kind, factory); }
  runnerKindFor(spec: ModelSpec): string { const r = spec.quirks?.runner; return typeof r === 'string' && r.trim() ? r.trim() : 'llama-server'; }
  isRunning(shortName: string): boolean { return this.active.has(shortName); }

  checkAvailability(spec: ModelSpec): { readonly available: boolean; readonly reason?: string } {
    const kind = this.runnerKindFor(spec);
    if (!this.factories.has(kind)) return { available: false, reason: `Local runner "${kind}" is not available yet` };
    const minRamGb = spec.min_ram_gb ?? 0;
    if (minRamGb > 0) {
      const freeBytes = this.getFreeRamBytes();
      if (freeBytes < minRamGb * BYTES_PER_GIB) {
        return { available: false, reason: `Insufficient free RAM for ${spec.short_name}: need ${minRamGb} GB, only ${(freeBytes / BYTES_PER_GIB).toFixed(1)} GB free` };
      }
    }
    return { available: true };
  }

  async withRunner<T>(spec: ModelSpec, signal: AbortSignal | undefined, fn: (h: RunnerHandle) => Promise<T>): Promise<T> {
    if (signal?.aborted) throw cancelledError('local', spec.short_name, signal.reason);
    let entry = this.active.get(spec.short_name);
    if (!entry) {
      const check = this.checkAvailability(spec);
      if (!check.available) throw callError('unavailable', 'local', spec.short_name, false, check.reason ?? `Local runner unavailable for "${spec.short_name}"`);
      entry = { handle: await this.factories.get(this.runnerKindFor(spec))!(spec, { limits: this.limits, signal }), inFlight: 0, lastUsedAt: this.now() };
      this.active.set(spec.short_name, entry);
    }
    if (entry.idleTimer !== undefined) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; }
    entry.inFlight += 1;
    entry.lastUsedAt = this.now();
    try { return await fn(entry.handle); }
    finally {
      entry.inFlight -= 1;
      entry.lastUsedAt = this.now();
      if (entry.inFlight === 0 && this.active.get(spec.short_name) === entry) {
        entry.idleTimer = setTimeout(() => { if (entry!.inFlight === 0 && this.active.get(spec.short_name) === entry) void this.stop(spec.short_name); }, this.limits.LOCAL_MODEL_IDLE_SHUTDOWN_MS);
        unrefTimer(entry.idleTimer);
      }
    }
  }

  async stop(shortName: string): Promise<void> {
    const entry = this.active.get(shortName);
    if (!entry) return;
    this.active.delete(shortName);
    if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
    await entry.handle.stop();
  }

  async stopAll(): Promise<void> { await Promise.all([...this.active.keys()].map((n) => this.stop(n))); }
}
