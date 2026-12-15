// Local runner supervisor: single-flight start, child tracking, RAM check, idle shutdown.

import { totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ModelCallError, type Limits, type ModelSpec } from '@olympus/memory-core';
import { safeInstanceOf } from '../err-msg.ts';
import { finishLocalRunnerCause } from '../providers/index.ts';
import {
  extractPinnedRuntimeArtifact,
  resolveModelAssets,
  type DownloadProgressEvent,
} from './downloader.ts';
import { buildEmbedCommand } from './embed-config.ts';
import {
  isLocalRunnerFailure,
  raceWithAbort,
  runnerCancel,
  runnerFail,
  unrefTimer,
  type LocalRunnerFailure,
  type TrackedChild,
} from './process.ts';
import { spawnLlamaServer, spawnStdioEmbedRunner, type RunnerHandle } from './runners.ts';

export {
  spawnStdioEmbedRunner,
  type CustomRunnerHandle,
  type EmbedRunnerHandle,
  type HttpRunnerHandle,
  type RunnerHandle,
} from './runners.ts';

const bytesToGiB = (bytes: number): number => bytes / 1024 / 1024 / 1024;
const SHIPPED_EMBED_HELPER_PATH = fileURLToPath(new URL('./embed-helper.ts', import.meta.url));

export type RunnerFactory = (
  spec: ModelSpec,
  ctx: {
    readonly limits: Limits;
    readonly signal?: AbortSignal;
    readonly modelPath: string | null;
    readonly libraryPath?: string | null;
    readonly librarySha256?: string | null;
    readonly cacheDir?: string | null;
  },
) => Promise<RunnerHandle>;

export interface LocalRunnerSupervisorOptions {
  readonly limits: Limits;
  readonly getFreeRamBytes?: () => number;
  readonly runners?: Readonly<Record<string, RunnerFactory>>;
  readonly embedHelperCommand?:
    | readonly string[]
    | ((spec: ModelSpec, modelPath: string | null) => readonly string[]);
  readonly llamaServerBin?: string;
  readonly platformKey?: string;
  readonly modelsDir?: string;
  readonly modelPathResolver?: (spec: ModelSpec) => string | null;
  readonly libraryPathResolver?: (spec: ModelSpec) => string | null;
  readonly fetchImpl?: typeof fetch;
  readonly onDownloadProgress?: (event: DownloadProgressEvent) => void;
  readonly now?: () => number;
}

interface ActiveRunner {
  readonly spec: ModelSpec;
  readonly handle: RunnerHandle;
  inFlight: number;
  lastUsedAt: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface PendingStart {
  readonly spec: ModelSpec;
  readonly controller: AbortController;
  promise: Promise<ActiveRunner>;
  waiters: number;
  stopped: boolean;
}

export function runnerKindFor(spec: ModelSpec): string {
  const raw = spec.quirks?.runner;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : 'llama-server';
}

export class LocalRunnerSupervisor {
  private readonly opts: LocalRunnerSupervisorOptions;
  private readonly limits: Limits;
  private readonly getFreeRamBytes: () => number;
  private readonly platformKey: string;
  private readonly now: () => number;
  private readonly factories = new Map<string, RunnerFactory>();
  private readonly active = new Map<string, ActiveRunner>();
  private readonly starting = new Map<string, PendingStart>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly trackedChildren = new Map<string, Set<TrackedChild>>();

  constructor(options: LocalRunnerSupervisorOptions) {
    if (!options?.limits) {
      throw new Error('LocalRunnerSupervisor requires limits');
    }
    this.opts = options;
    this.limits = options.limits;
    this.getFreeRamBytes = options.getFreeRamBytes ?? totalmem;
    this.platformKey = options.platformKey ?? `${process.platform}-${process.arch}`;
    this.now = options.now ?? Date.now;

    this.factories.set('embed-stdio', (spec, ctx) =>
      spawnStdioEmbedRunner(
        buildEmbedCommand(options.embedHelperCommand, SHIPPED_EMBED_HELPER_PATH, spec, ctx),
        spec,
        ctx.limits.MODEL_CONNECT_TIMEOUT_MS,
        ctx.signal,
        (tracked) => this.trackChild(spec.short_name, tracked),
      ),
    );

    this.factories.set('llama-server', async (spec, ctx) => {
      const bin = options.llamaServerBin?.trim() || ctx.libraryPath?.trim() || '';
      if (!bin || !ctx.modelPath) throw runnerFail('did_not_start');
      return spawnLlamaServer(
        bin,
        ctx.modelPath,
        spec,
        ctx.limits.MODEL_CONNECT_TIMEOUT_MS,
        ctx.limits.LOCAL_MODEL_START_POLL_MS,
        options.fetchImpl ?? fetch,
        ctx.signal,
        (tracked) => this.trackChild(spec.short_name, tracked),
      );
    });

    for (const [kind, factory] of Object.entries(options.runners ?? {})) {
      this.factories.set(kind, factory);
    }
  }

  /** Extension point for Milestone 2 runners (whisper, reranker, litert-chat). */
  registerRunner(kind: string, factory: RunnerFactory): void {
    this.factories.set(kind, factory);
  }

  runnerKindFor(spec: ModelSpec): string {
    return runnerKindFor(spec);
  }

  isRunning(spec: ModelSpec): boolean {
    const entry = this.active.get(spec.short_name);
    return entry !== undefined && (entry.handle.isAlive ? entry.handle.isAlive() : true);
  }

  checkAvailability(spec: ModelSpec): { readonly available: boolean; readonly reason?: string } {
    const kind = this.runnerKindFor(spec);
    if (!this.factories.has(kind)) {
      return { available: false, reason: `Local runner "${kind}" is not available yet` };
    }
    const rawPlatforms = spec.quirks?.platforms;
    if (Array.isArray(rawPlatforms) && rawPlatforms.length > 0) {
      const allowed = rawPlatforms.filter(
        (p): p is string => typeof p === 'string' && p.length > 0,
      );
      if (allowed.length > 0 && !allowed.includes(this.platformKey)) {
        return {
          available: false,
          reason: `Model ${spec.short_name} requires ${allowed.join(' or ')} (this machine is ${this.platformKey})`,
        };
      }
    }
    if (kind === 'llama-server') {
      const hasBin = Boolean(
        this.opts.llamaServerBin?.trim() ||
          this.opts.libraryPathResolver?.(spec) ||
          extractPinnedRuntimeArtifact(spec, this.platformKey),
      );
      if (!hasBin) {
        return {
          available: false,
          reason: `No llama-server binary or pinned runtime archive is available for ${this.platformKey}`,
        };
      }
    }
    const minRamGb = spec.min_ram_gb ?? 0;
    const freeGb = minRamGb > 0 ? bytesToGiB(this.getFreeRamBytes()) : 0;
    if (minRamGb > 0 && freeGb < minRamGb) {
      return {
        available: false,
        reason: `Insufficient free RAM for ${spec.short_name}: need ${minRamGb} GB, only ${freeGb.toFixed(1)} GB free`,
      };
    }
    return { available: true };
  }

  private trackChild(key: string, tracked: TrackedChild): void {
    const set = this.trackedChildren.get(key) ?? new Set<TrackedChild>();
    this.trackedChildren.set(key, set);
    set.add(tracked);
    void tracked.exitPromise.finally(() => {
      const current = this.trackedChildren.get(key);
      current?.delete(tracked);
      if (current?.size === 0) this.trackedChildren.delete(key);
    });
  }

  private async reapTrackedChildren(key: string): Promise<void> {
    const children = this.trackedChildren.get(key);
    if (!children || children.size === 0) return;
    const graceMs = this.limits.MODEL_CONNECT_TIMEOUT_MS;
    await Promise.all([...children].map((tracked) => tracked.terminate(graceMs)));
  }

  private markInUse(entry: ActiveRunner): ActiveRunner {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.inFlight += 1;
    entry.lastUsedAt = this.now();
    return entry;
  }

  private beginStart(spec: ModelSpec): PendingStart {
    const key = spec.short_name;
    const controller = new AbortController();
    const pending: PendingStart = {
      spec,
      controller,
      promise: undefined as unknown as Promise<ActiveRunner>,
      waiters: 0,
      stopped: false,
    };

    const startPromise = (async (): Promise<ActiveRunner> => {
      try {
        const assets = await resolveModelAssets(
          spec,
          { ...this.opts, platformKey: this.platformKey },
          controller.signal,
        );
        if (pending.stopped || this.starting.get(key) !== pending) throw runnerCancel();
        const factory = this.factories.get(this.runnerKindFor(spec));
        if (!factory) throw runnerFail('did_not_start');
        let handle: RunnerHandle;
        try {
          handle = await factory(spec, {
            limits: this.limits,
            signal: controller.signal,
            ...assets,
          });
        } catch (err) {
          if (controller.signal.aborted) throw runnerCancel();
          if (isLocalRunnerFailure(err) || safeInstanceOf(err, ModelCallError)) throw err;
          throw runnerFail('did_not_start');
        }
        if (pending.stopped || this.starting.get(key) !== pending) {
          await handle.stop().catch(() => undefined);
          await this.reapTrackedChildren(key);
          throw runnerCancel();
        }
        const entry: ActiveRunner = { spec, handle, inFlight: 0, lastUsedAt: this.now() };
        this.starting.delete(key);
        this.active.set(key, entry);
        return entry;
      } catch (err) {
        if (!this.active.has(key)) await this.reapTrackedChildren(key);
        throw err;
      } finally {
        if (this.starting.get(key) === pending) this.starting.delete(key);
      }
    })();

    void startPromise.catch(() => undefined);
    pending.promise = startPromise;
    this.starting.set(key, pending);
    return pending;
  }

  private async acquireRunner(spec: ModelSpec, signal?: AbortSignal): Promise<ActiveRunner> {
    const key = spec.short_name;
    while (true) {
      if (signal?.aborted) throw runnerCancel();

      const inFlightStop = this.stopping.get(key);
      if (inFlightStop) {
        await raceWithAbort(inFlightStop, signal);
        continue;
      }

      const existing = this.active.get(key);
      if (existing) {
        const alive = existing.handle.isAlive ? existing.handle.isAlive() : true;
        if (alive) return this.markInUse(existing);
        await raceWithAbort(this.stop(spec), signal);
        continue;
      }

      let pending = this.starting.get(key);
      if (pending?.stopped) {
        await raceWithAbort(
          pending.promise.catch(() => undefined),
          signal,
        );
        continue;
      }
      if (!pending) {
        if (!this.checkAvailability(spec).available) throw runnerFail('did_not_start');
        pending = this.beginStart(spec);
      }

      pending.waiters += 1;
      try {
        const started = await raceWithAbort(pending.promise, signal);
        const alive = !started.handle.isAlive || started.handle.isAlive();
        if (this.active.get(key) === started && alive) return this.markInUse(started);
      } finally {
        pending.waiters -= 1;
        if (pending.waiters === 0 && this.starting.get(key) === pending && !pending.stopped) {
          pending.stopped = true;
          pending.controller.abort(new Error('All callers cancelled before startup completed'));
        }
      }
    }
  }

  async withRunner<T>(
    spec: ModelSpec,
    signal: AbortSignal | undefined,
    fn: (handle: RunnerHandle) => Promise<T>,
    onRunnerFailure?: (failure: LocalRunnerFailure) => Promise<never>,
  ): Promise<T> {
    const mapFailure = (err: unknown): Promise<never> => {
      if (!isLocalRunnerFailure(err)) throw err;
      if (onRunnerFailure) return onRunnerFailure(err);
      return finishLocalRunnerCause({
        runnerCause: err.runnerCause,
        detail: err.detail,
        nums: err.nums,
        spec,
        signal,
      });
    };
    const entry = await this.acquireRunner(spec, signal).catch(mapFailure);
    try {
      return await fn(entry.handle);
    } catch (err) {
      return await mapFailure(err);
    } finally {
      entry.inFlight -= 1;
      entry.lastUsedAt = this.now();
      if (entry.inFlight === 0 && this.active.get(spec.short_name) === entry) {
        entry.idleTimer = setTimeout(() => {
          if (entry.inFlight === 0 && this.active.get(spec.short_name) === entry) {
            void this.stop(spec);
          }
        }, this.limits.LOCAL_MODEL_IDLE_SHUTDOWN_MS);
        unrefTimer(entry.idleTimer);
      }
    }
  }

  async stop(spec: ModelSpec): Promise<void> {
    const key = spec.short_name;
    const existingStop = this.stopping.get(key);
    if (existingStop) return existingStop;

    const runStop = (async (): Promise<void> => {
      const pending = this.starting.get(key);
      if (pending) {
        pending.stopped = true;
        pending.controller.abort(new Error(`Local runner "${key}" stopped`));
        await pending.promise.catch(() => undefined);
      }
      const entry = this.active.get(key);
      if (entry) {
        this.active.delete(key);
        if (entry.idleTimer !== undefined) clearTimeout(entry.idleTimer);
        await entry.handle.stop().catch(() => undefined);
      }
      await this.reapTrackedChildren(key);
    })();

    this.stopping.set(key, runStop);
    try {
      await runStop;
    } finally {
      if (this.stopping.get(key) === runStop) this.stopping.delete(key);
    }
  }

  async stopAll(): Promise<void> {
    const specs = new Map<string, ModelSpec>();
    for (const [key, pending] of this.starting) specs.set(key, pending.spec);
    for (const [key, entry] of this.active) specs.set(key, entry.spec);
    await Promise.all([...specs.values()].map((spec) => this.stop(spec)));
    await Promise.all([...this.trackedChildren.keys()].map((key) => this.reapTrackedChildren(key)));
  }
}
