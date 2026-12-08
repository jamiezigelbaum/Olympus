// Local runner supervisor: single-flight start, child tracking, RAM check, idle shutdown.

import { freemem } from 'node:os';
import { isModelCallError, type Limits, type ModelSpec } from '@olympus/memory-core';
import {
  downloadPinnedArtifact,
  extractPinnedArtifact,
  type DownloadProgressEvent,
} from './downloader.ts';
import {
  localCancel,
  localErr,
  raceWithAbort,
  unrefTimer,
  type TrackedChild,
} from './process.ts';
import {
  spawnLlamaServer,
  spawnStdioEmbedRunner,
  type CustomRunnerHandle,
  type EmbedRunnerHandle,
  type HttpRunnerHandle,
  type RunnerHandle,
} from './runners.ts';

export {
  spawnStdioEmbedRunner,
  type CustomRunnerHandle,
  type EmbedRunnerHandle,
  type HttpRunnerHandle,
  type RunnerHandle,
};

const bytesToGiB = (bytes: number): number => bytes / 1024 / 1024 / 1024;

export type RunnerFactory = (
  spec: ModelSpec,
  ctx: {
    readonly limits: Limits;
    readonly signal?: AbortSignal;
    readonly modelPath: string | null;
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
  readonly modelsDir?: string;
  readonly modelPathResolver?: (spec: ModelSpec) => string | null;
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

export class LocalRunnerSupervisor {
  private readonly limits: Limits;
  private readonly getFreeRamBytes: () => number;
  private readonly factories = new Map<string, RunnerFactory>();
  private readonly active = new Map<string, ActiveRunner>();
  private readonly starting = new Map<string, PendingStart>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly trackedChildren = new Map<string, Set<TrackedChild>>();
  private readonly modelsDir?: string;
  private readonly modelPathResolver?: (spec: ModelSpec) => string | null;
  private readonly fetchImpl?: typeof fetch;
  private readonly onDownloadProgress?: (event: DownloadProgressEvent) => void;
  private readonly now: () => number;

  constructor(options: LocalRunnerSupervisorOptions) {
    if (!options?.limits) {
      throw new Error('LocalRunnerSupervisor requires limits');
    }
    this.limits = options.limits;
    this.getFreeRamBytes = options.getFreeRamBytes ?? freemem;
    this.modelsDir = options.modelsDir;
    this.modelPathResolver = options.modelPathResolver;
    this.fetchImpl = options.fetchImpl;
    this.onDownloadProgress = options.onDownloadProgress;
    this.now = options.now ?? Date.now;

    this.factories.set('embed-stdio', (spec, ctx) => {
      const cfg = options.embedHelperCommand;
      const base = typeof cfg === 'function' ? cfg(spec, ctx.modelPath) : (cfg ?? []);
      const cmd =
        typeof cfg === 'function' || !ctx.modelPath || base.length === 0
          ? base
          : [...base, '--model', ctx.modelPath];
      return spawnStdioEmbedRunner(
        cmd,
        spec,
        ctx.limits.MODEL_CONNECT_TIMEOUT_MS,
        ctx.signal,
        (tracked) => this.trackChild(spec.short_name, tracked),
      );
    });

    this.factories.set('llama-server', async (spec, ctx) => {
      if (!options.llamaServerBin || !ctx.modelPath) {
        const msg = `Local llama-server binary or model not installed for "${spec.short_name}"`;
        throw localErr('unavailable', spec, false, msg);
      }
      return spawnLlamaServer(
        options.llamaServerBin,
        ctx.modelPath,
        spec,
        ctx.limits.MODEL_CONNECT_TIMEOUT_MS,
        this.fetchImpl ?? fetch,
        ctx.signal,
        (tracked) => this.trackChild(spec.short_name, tracked),
      );
    });

    if (options.runners) {
      for (const [kind, factory] of Object.entries(options.runners)) {
        this.factories.set(kind, factory);
      }
    }
  }

  /** Extension point for Milestone 2 runners (whisper, reranker, litert-chat). */
  registerRunner(kind: string, factory: RunnerFactory): void {
    this.factories.set(kind, factory);
  }

  runnerKindFor(spec: ModelSpec): string {
    const raw = spec.quirks?.runner;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : 'llama-server';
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
    const minRamGb = spec.min_ram_gb ?? 0;
    if (minRamGb > 0) {
      const freeGb = bytesToGiB(this.getFreeRamBytes());
      if (freeGb < minRamGb) {
        return {
          available: false,
          reason:
            `Insufficient free RAM for ${spec.short_name}: need ${minRamGb} GB, ` +
            `only ${freeGb.toFixed(1)} GB free`,
        };
      }
    }
    return { available: true };
  }

  private trackChild(key: string, tracked: TrackedChild): void {
    let set = this.trackedChildren.get(key);
    if (!set) {
      set = new Set<TrackedChild>();
      this.trackedChildren.set(key, set);
    }
    set.add(tracked);
    void tracked.exitPromise.finally(() => {
      const current = this.trackedChildren.get(key);
      if (!current) return;
      current.delete(tracked);
      if (current.size === 0) this.trackedChildren.delete(key);
    });
  }

  private async reapTrackedChildren(key: string): Promise<void> {
    const children = this.trackedChildren.get(key);
    if (!children || children.size === 0) return;
    const graceMs = this.limits.MODEL_CONNECT_TIMEOUT_MS;
    await Promise.all([...children].map((tracked) => tracked.terminate(graceMs)));
  }

  private async ensureModelPath(spec: ModelSpec, signal?: AbortSignal): Promise<string | null> {
    const artifact = extractPinnedArtifact(spec);
    if (artifact && this.modelsDir) {
      try {
        return await downloadPinnedArtifact(artifact, {
          spec,
          destDir: this.modelsDir,
          limits: this.limits,
          signal,
          onProgress: this.onDownloadProgress,
          fetchImpl: this.fetchImpl,
        });
      } catch (err) {
        if (signal?.aborted) throw localCancel(spec, signal.reason);
        const message = err instanceof Error ? err.message : String(err);
        const text = `Failed to fetch pinned artifact for "${spec.short_name}": ${message}`;
        throw localErr('unavailable', spec, true, text, err);
      }
    }
    return this.modelPathResolver ? this.modelPathResolver(spec) : null;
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
        const modelPath = await this.ensureModelPath(spec, controller.signal);
        if (pending.stopped || this.starting.get(key) !== pending) {
          throw localCancel(spec, controller.signal.reason);
        }
        const factory = this.factories.get(this.runnerKindFor(spec));
        if (!factory) {
          const msg = `Local runner "${this.runnerKindFor(spec)}" is not available yet`;
          throw localErr('unavailable', spec, false, msg);
        }
        let handle: RunnerHandle;
        try {
          handle = await factory(spec, {
            limits: this.limits,
            signal: controller.signal,
            modelPath,
          });
        } catch (err) {
          if (controller.signal.aborted) throw localCancel(spec, controller.signal.reason);
          if (isModelCallError(err)) throw err;
          const detail = err instanceof Error ? err.message : String(err);
          const msg = `Failed to start local runner for "${spec.short_name}": ${detail}`;
          throw localErr('unavailable', spec, true, msg, err);
        }
        if (pending.stopped || this.starting.get(key) !== pending) {
          await handle.stop().catch(() => undefined);
          await this.reapTrackedChildren(key);
          throw localCancel(spec, controller.signal.reason);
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
      if (signal?.aborted) throw localCancel(spec, signal.reason);

      const inFlightStop = this.stopping.get(key);
      if (inFlightStop) {
        await raceWithAbort(inFlightStop, spec, signal);
        continue;
      }

      const existing = this.active.get(key);
      if (existing) {
        const alive = existing.handle.isAlive ? existing.handle.isAlive() : true;
        if (alive) return this.markInUse(existing);
        await raceWithAbort(this.stop(spec), spec, signal);
        continue;
      }

      let pending = this.starting.get(key);
      if (pending?.stopped) {
        await raceWithAbort(pending.promise.catch(() => undefined), spec, signal);
        continue;
      }
      if (!pending) {
        const check = this.checkAvailability(spec);
        if (!check.available) {
          const msg = check.reason ?? `Local runner unavailable for "${spec.short_name}"`;
          throw localErr('unavailable', spec, false, msg);
        }
        pending = this.beginStart(spec);
      }

      pending.waiters += 1;
      try {
        const started = await raceWithAbort(pending.promise, spec, signal);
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
  ): Promise<T> {
    const entry = await this.acquireRunner(spec, signal);
    try {
      return await fn(entry.handle);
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
