// Single engine daemon lifecycle (Plan 11.8, P16, P21, R27, freeze review D/F, Wall 3, Amendments 43 & 44).
// Written startup order:
//   1. limits -> 2. credentials -> 3. store -> 4. models -> 5. background scope ->
//   6. extractors -> 7. queue -> 8. verbs -> 9. settings -> 10. executors & sign-in door ->
//   11. gate -> 12. ingest -> 13. status parts.
// Serves reads before background work starts and stops cleanly on SIGTERM.

import { isAbsolute } from 'node:path';
import type { ModelRouter, Queue, ResolvedLimits, Store, Verbs } from '@olympus/memory-core';
import { EngineApiError, type Gate, type StatusParts } from '../contracts.ts';
import type { EnginePart, HealthResponse } from './api-types.ts';
import type {
  EngineConnectorContext,
  EngineConnectorContextInput,
  EngineDependencies,
  EngineExecutorsDeps,
  EnginePostGateDeps,
  HoldDataFolder,
} from './deps.ts';
import { type LoopbackHttpServer, startLoopbackHttpServer } from './http-server.ts';
import { logEngineEvent, summarizeUnexpectedError } from './log.ts';
import {
  createPolicyStore,
  type PolicyStore,
  readLimitsHolder,
  reconcileApprovedLimitRaises,
} from './policy.ts';
import { createEngineRouter } from './routes.ts';
import { createEngineSettingsExecutor } from './settings.ts';
import { createTokenManager, type TokenManager } from './tokens.ts';
import { createUnlockManager, type PasskeyVerifier, type UnlockManager } from './unlock.ts';

const MAX_TCP_PORT = 65_535; // number-ok: TCP port ceiling

interface EngineStopState {
  readonly server: LoopbackHttpServer | null;
  readonly bgStarted: Promise<void>;
  readonly queue: Queue;
  readonly store: Store | null;
}

/** Ordered shutdown sequence; every step runs and all failures are reported together. */
export const ENGINE_STOP_STEPS = [
  { id: 'server.close', run: (s: EngineStopState) => s.server?.beginServerClose() },
  { id: 'closeIdleConnections', run: (s: EngineStopState) => s.server?.closeIdleConnections() },
  { id: 'closeAllConnections', run: (s: EngineStopState) => s.server?.closeAllConnections() },
  { id: 'queue.start', run: (s: EngineStopState) => s.bgStarted },
  { id: 'queue.stop', run: (s: EngineStopState) => s.queue.stop() },
  { id: 'store.close', run: (s: EngineStopState) => s.store?.close() },
] as const;

const activeDaemonFolders = new Set<string>();

class EngineFolderLockedError extends Error {
  readonly code = 'data_folder_locked' as const;
  readonly dataDir: string;

  constructor(dataDir: string) {
    super(`data_folder_locked: data folder "${dataDir}" is already running an engine`);
    this.name = 'DataFolderLockedError';
    this.dataDir = dataDir;
  }
}

async function runStartupStage<T>(stage: string, build: () => T | Promise<T>): Promise<T> {
  try {
    return await build();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Engine startup failed at stage "${stage}": ${detail}`, { cause: err });
  }
}

export interface EngineDaemonConfig {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly holdDataFolder: HoldDataFolder;
  readonly dashboardBaseUrl: string;
  readonly homeDir?: string;
  readonly engineVersion?: string;
  readonly allowedOrigins?: readonly string[];
  readonly passkeyVerifier?: PasskeyVerifier;
  readonly deps: EngineDependencies;
  readonly installSignalHandlers?: boolean;
  readonly onSignalStop?: () => void;
  readonly restart?: () => Promise<void> | void;
  readonly nowMs?: () => number;
}

export interface EngineDaemon {
  readonly dataDir: string;
  readonly port: number;
  readonly url: string;
  readonly policy: PolicyStore;
  readonly tokens: TokenManager;
  readonly unlock: UnlockManager;
  readonly models: ModelRouter;
  readonly verbs: Verbs;
  readonly queue: Queue;
  getLimits(): ResolvedLimits;
  createConnectorContext(input: EngineConnectorContextInput): EngineConnectorContext;
  getHealth(): HealthResponse;
  stop(): Promise<void>;
}

function assertDaemonConfig(config: EngineDaemonConfig): void {
  if (typeof config.dataDir !== 'string' || !isAbsolute(config.dataDir)) {
    throw new Error(`data folder must be an absolute path: ${String(config.dataDir)}`);
  }
  if (typeof config.host !== 'string' || !config.host.trim()) {
    throw new Error(`Invalid host: ${String(config.host)}`);
  }
  if (config.homeDir !== undefined && !isAbsolute(config.homeDir)) {
    throw new Error(`home folder must be an absolute path: ${config.homeDir}`);
  }
  if (
    typeof config.port !== 'number' ||
    !Number.isInteger(config.port) ||
    config.port < 1 ||
    config.port > MAX_TCP_PORT
  ) {
    throw new Error(`Invalid port: ${String(config.port)}`);
  }
  if (typeof config.holdDataFolder !== 'function') {
    throw new Error('holdDataFolder is required to start the engine');
  }
  if (typeof config.dashboardBaseUrl !== 'string' || !config.dashboardBaseUrl.trim()) {
    throw new Error('dashboardBaseUrl is required to start the engine');
  }
  let parsed: URL;
  try {
    parsed = new URL(config.dashboardBaseUrl);
  } catch (err) {
    throw new Error(`Invalid dashboardBaseUrl: ${config.dashboardBaseUrl}`, { cause: err });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`dashboardBaseUrl must use http or https: ${config.dashboardBaseUrl}`);
  }
}

export async function startEngineDaemon(config: EngineDaemonConfig): Promise<EngineDaemon> {
  assertDaemonConfig(config);
  const nowMs = config.nowMs ?? Date.now;
  const startedAt = nowMs();
  const { dataDir, host, port: requestedPort, dashboardBaseUrl } = config;
  const engineVersion = config.engineVersion ?? '2.0.0-alpha.0';

  const hold = config.holdDataFolder(dataDir);
  if (activeDaemonFolders.has(hold.canonicalDir)) {
    throw new EngineFolderLockedError(dataDir);
  }
  activeDaemonFolders.add(hold.canonicalDir);

  let store: Store | null = null;
  let queue: Queue | null = null;
  let server: LoopbackHttpServer | null = null;
  try {
    // 1. limits (plus policy and unlock holders)
    const policy = await createPolicyStore(dataDir, nowMs);
    const resolvedLimits = await policy.transact(async (current, writePolicy) => {
      const loaded = await readLimitsHolder(dataDir, current.approved_limit_raises);
      try {
        return {
          write: false,
          result: await reconcileApprovedLimitRaises(dataDir, current, writePolicy, loaded),
        };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(`Cannot write policy file ${policy.filePath}: ${detail}`, { cause: err });
      }
    });
    const allowedOrigins = [...(config.allowedOrigins ?? [])];
    const unlock = await createUnlockManager({
      dataDir,
      limits: resolvedLimits.values,
      allowedOrigins,
      verifier: config.passkeyVerifier,
      nowMs,
    });

    // 2. credentials
    const credentials = await runStartupStage('credentials', () =>
      config.deps.credentials({ dataDir, limits: resolvedLimits.values }),
    );

    // 3. store
    const openedStore = await runStartupStage('store', () =>
      config.deps.openStore(resolvedLimits.values),
    );
    store = openedStore;
    let readyForReads = false;

    // 4. models (with the spend ledger over the store)
    const models: ModelRouter = await runStartupStage('models', () =>
      config.deps.createModels(resolvedLimits.values, {
        dataDir,
        store: openedStore,
        credentials,
        limits: resolvedLimits.values,
        nowMs,
      }),
    );

    // 5. background scope
    const elevatedScope = await runStartupStage('background scope', () =>
      config.deps.gate.mintEngineBackgroundReadScope(),
    );

    // 6. extractors and sort stage
    const extractorsDeps = {
      dataDir,
      limits: resolvedLimits.values,
      store: openedStore,
      models,
      credentials,
      elevatedScope,
      nowMs,
    };
    const extractors = await runStartupStage('extractors', () =>
      config.deps.queue.deps.extractors(extractorsDeps),
    );
    const sortStage = await runStartupStage('sort stage', () => {
      if (typeof config.deps.createSortStage !== 'function') {
        throw new Error('createSortStage is required to start the engine');
      }
      return config.deps.createSortStage({ ...extractorsDeps, policy });
    });

    // 7. queue
    const openedQueue: Queue = await runStartupStage('queue', () =>
      config.deps.queue.createQueue({
        ...config.deps.queue.deps,
        extractors,
        sortStage,
        store: openedStore,
        models,
        connectorRegistry: config.deps.connectorRegistry,
        credentialStore: credentials,
        limits: resolvedLimits.values,
        elevatedScope,
        nowMs,
      }),
    );
    queue = openedQueue;

    // 8. verbs
    const verbs: Verbs = await runStartupStage('verbs', () =>
      config.deps.createVerbs({
        store: openedStore,
        models,
        limits: resolvedLimits.values,
        connectorRegistry: config.deps.connectorRegistry,
        freshness: openedQueue,
        nowMs,
      }),
    );

    // 9. settings
    const tokens = createTokenManager(credentials, nowMs);
    const failedBackgroundParts = new Set<EnginePart>();
    const getHealth = (): HealthResponse => {
      const failed = [...failedBackgroundParts];
      return {
        status:
          store === null || failed.length > 0 ? 'degraded' : readyForReads ? 'ok' : 'starting',
        ready_for_reads: readyForReads && store !== null,
        engine_version: engineVersion,
        uptime_ms: Math.max(0, nowMs() - startedAt),
        pid: process.pid,
        started_at: startedAt,
        ...(failed.length > 0 ? { failed_parts: failed } : {}),
      };
    };

    let stopFn: () => Promise<void> = async () => {};
    const requestRestart = (): Promise<void> | void => {
      if (config.restart) return config.restart();
      setImmediate(() => {
        void stopFn()
          .catch((err) => {
            logEngineEvent({
              code: 'restart_shutdown_failed',
              fault: summarizeUnexpectedError(err),
            });
          })
          .finally(() => process.exit(0));
      });
    };

    let builtGate: Gate | null = null;
    let builtStatusParts: StatusParts | null = null;
    const mustInit = <T>(val: T | null, label: string): T => {
      if (!val) throw new EngineApiError('engine_unavailable', `${label} not initialized`);
      return val;
    };
    const settings = createEngineSettingsExecutor({
      dataDir,
      dashboardBaseUrl,
      homeDir: config.homeDir,
      engineVersion,
      limits: resolvedLimits,
      policy,
      tokens,
      unlock,
      queue: openedQueue,
      models,
      getGate: () => mustInit(builtGate, 'Gate'),
      getStatusParts: () => mustInit(builtStatusParts, 'Status parts'),
      getHealth,
      getPort: () => server?.port ?? requestedPort,
      isStoreOpen: () => store !== null,
      getFailedBackgroundParts: () => [...failedBackgroundParts],
      requestRestart,
    });

    // 10. executors and sign-in door
    const executorDeps: EngineExecutorsDeps = {
      ...extractorsDeps,
      host,
      port: requestedPort,
      dashboardBaseUrl,
      connectorRegistry: config.deps.connectorRegistry,
      queue: openedQueue,
      verbs,
      policy,
    };
    const { executors: extraExecutors, signInDoor } = await runStartupStage(
      'executors',
      async () => {
        const bundle = await config.deps.createExecutors(executorDeps);
        const door = bundle?.signInDoor;
        if (
          !Array.isArray(bundle?.executors) ||
          typeof door?.openSignIn !== 'function' ||
          typeof door?.completeCallback !== 'function' ||
          typeof door?.storeSecret !== 'function'
        ) {
          throw new Error('createExecutors must return executors and SignInDoor');
        }
        return bundle;
      },
    );

    // 11. gate
    const gate = await runStartupStage('gate', () =>
      config.deps.gate.createGate({
        store: openedStore,
        dataDir,
        dashboardBaseUrl,
        verbs,
        policy,
        executors: [settings, ...extraExecutors],
        limits: resolvedLimits.values,
        nowMs,
      }),
    );
    builtGate = gate;

    // 12. ingest handler
    const postGateDeps: EnginePostGateDeps = { ...executorDeps, gate };
    const ingest = await runStartupStage('ingest', () => config.deps.ingest(postGateDeps));

    // 13. status parts
    const statusParts = await runStartupStage('status parts', () =>
      config.deps.statusParts(postGateDeps),
    );
    builtStatusParts = statusParts;

    const isAllowedHost = (rawHeader: string | undefined): boolean => {
      if (!rawHeader) return false;
      const trimmed = rawHeader.trim().toLowerCase();
      if (!trimmed || /[\s/@?#\\]/.test(trimmed)) return false;
      const activePort = server?.port ?? requestedPort;
      const allowed = new Set<string>([
        `127.0.0.1:${activePort}`,
        `localhost:${activePort}`,
        `[::1]:${activePort}`,
        `${host.toLowerCase()}:${activePort}`,
      ]);
      for (const candidate of allowedOrigins) {
        try {
          allowed.add(new URL(candidate).host.toLowerCase());
        } catch {
          // Ignore malformed configured origin entries.
        }
      }
      return allowed.has(trimmed);
    };

    const router = createEngineRouter({
      gate,
      ingest,
      signInDoor,
      tokens,
      unlock,
      limits: resolvedLimits.values,
      limitsResponse: { engine_version: engineVersion, limits: resolvedLimits.entries },
      getHealth,
      isAllowedHost,
    });

    server = await startLoopbackHttpServer(host, requestedPort, router);
    const localOrigin = `http://localhost:${server.port}`;
    if (!allowedOrigins.includes(localOrigin)) allowedOrigins.push(localOrigin);
    readyForReads = true;

    // Background work starts ONLY after HTTP reads are live (P16).
    let stopped = false;
    const startBackground = (part: EnginePart, start: () => Promise<void>): Promise<void> => {
      const task = Promise.resolve().then(async () => {
        if (stopped) return;
        await start();
      });
      // Report failure immediately via closed code and stack frames only; stop() still awaits task.
      task.catch((err) => {
        failedBackgroundParts.add(part);
        logEngineEvent({
          code: 'background_start_failed',
          place: part,
          fault: summarizeUnexpectedError(err),
        });
      });
      return task;
    };
    const bgStarted = startBackground('queue', () => openedQueue.start());

    let stopPromise: Promise<void> | null = null;
    let onSignal: (() => void) | null = null;
    const stop = (): Promise<void> => {
      if (stopPromise) return stopPromise;
      stopped = true;
      readyForReads = false;
      stopPromise = (async () => {
        const errors: unknown[] = [];
        try {
          if (onSignal) {
            process.off('SIGTERM', onSignal);
            process.off('SIGINT', onSignal);
            onSignal = null;
          }
          const stopState: EngineStopState = {
            server,
            bgStarted,
            queue: openedQueue,
            store,
          };
          server = null;
          store = null;
          for (const step of ENGINE_STOP_STEPS) {
            try {
              const pending = step.run(stopState);
              if (pending instanceof Promise) await pending;
            } catch (err) {
              errors.push(err);
            }
          }
        } finally {
          activeDaemonFolders.delete(hold.canonicalDir);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) {
          throw new AggregateError(errors, `Engine shutdown failed with ${errors.length} errors`);
        }
      })();
      return stopPromise;
    };
    stopFn = stop;

    if (config.installSignalHandlers) {
      onSignal = () => {
        void stop()
          .catch((err) => {
            logEngineEvent({
              code: 'signal_shutdown_failed',
              fault: summarizeUnexpectedError(err),
            });
          })
          .finally(() => {
            config.onSignalStop?.();
          });
      };
      process.on('SIGTERM', onSignal);
      process.on('SIGINT', onSignal);
    }

    return {
      dataDir,
      port: server.port,
      url: server.url,
      policy,
      tokens,
      unlock,
      models,
      verbs,
      queue: openedQueue,
      getLimits: () => resolvedLimits,
      createConnectorContext: (input: EngineConnectorContextInput): EngineConnectorContext => ({
        ...input,
        limits: resolvedLimits.values,
      }),
      getHealth,
      stop,
    };
  } catch (err) {
    logEngineEvent({ code: 'engine_startup_failed', fault: summarizeUnexpectedError(err) });
    const errors: unknown[] = [err];
    for (const cleanup of [() => queue?.stop(), () => store?.close()]) {
      try {
        await cleanup();
      } catch (cleanupErr) {
        errors.push(cleanupErr);
      }
    }
    store = null;
    queue = null;
    activeDaemonFolders.delete(hold.canonicalDir);
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, `Engine startup failed with ${errors.length} errors`);
  }
}
