// Single engine daemon lifecycle (Plan 11.8, P16, P21, R27, freeze review D/F, Wall 3, Amendments 43 & 44).
// Written startup order:
//   1. limits -> 2. credentials -> 3. store -> 4. models -> 5. background scope ->
//   6. extractors -> 7. queue -> 8. verbs -> 9. settings -> 10. executors & sign-in door ->
//   11. gate -> 12. ingest -> 13. status parts.
// Serves reads before background work starts and stops cleanly on SIGTERM.

import { isAbsolute, join } from 'node:path';
import {
  fetchOriginalForItem,
  loadLimitsFromDataDir,
  type Connector,
  type ModelRouter,
  type Queue,
  type ResolvedLimits,
  type Store,
  type Verbs,
} from '@olympus/memory-core';
import { EngineApiError, type Gate, type StatusParts } from '../contracts.ts';
import { ensureSecondaryOAuthParts } from '../sources/oauth.ts';
import type { HealthResponse } from './api-types.ts';
import type {
  BackgroundStartPart,
  EngineConnectorContext,
  EngineConnectorContextInput,
  EngineDependencies,
  EngineExecutorsDeps,
  EnginePostGateDeps,
  HoldDataFolder,
} from './deps.ts';
import { createDiagnosticLogger } from './diagnostics.ts';
import {
  type HttpRequestContext,
  type HttpResponseSpec,
  type LoopbackHttpServer,
  startLoopbackHttpServer,
} from './http-server.ts';
import { createPolicyStore, type PolicyStore, reconcileApprovedLimitRaises } from './policy.ts';
import { createEngineRouter } from './routes.ts';
import { createEngineSettingsExecutor } from './settings.ts';
import { createTokenManager, type TokenManager } from './tokens.ts';
import { createUnlockManager, type PasskeyVerifier, type UnlockManager } from './unlock.ts';

const MAX_TCP_PORT = 65_535; // number-ok: TCP port ceiling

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
  readonly isHeadlessSession?: boolean;
  readonly engineVersion?: string;
  readonly allowedOrigins?: readonly string[];
  readonly passkeyVerifier?: PasskeyVerifier;
  readonly deps: EngineDependencies;
  readonly installSignalHandlers?: boolean;
  readonly onSignalStop?: () => void;
  readonly restart?: () => Promise<void> | void;
  readonly diagnosticLog?: boolean;
  readonly dashboardHandler?: (req: HttpRequestContext) => Promise<HttpResponseSpec | null>;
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

export async function startEngineDaemon(config: EngineDaemonConfig): Promise<EngineDaemon> {
  const nowMs = config.nowMs ?? Date.now;
  const startedAt = nowMs();
  const dataDir = config.dataDir;
  if (typeof dataDir !== 'string' || !isAbsolute(dataDir)) {
    throw new Error(`data folder must be an absolute path: ${String(dataDir)}`);
  }
  const host = config.host;
  if (typeof host !== 'string' || !host.trim()) {
    throw new Error(`Invalid host: ${String(host)}`);
  }
  if (config.homeDir !== undefined && !isAbsolute(config.homeDir)) {
    throw new Error(`home folder must be an absolute path: ${config.homeDir}`);
  }
  const requestedPort = config.port;
  if (
    typeof requestedPort !== 'number' ||
    !Number.isInteger(requestedPort) ||
    requestedPort < 1 ||
    requestedPort > MAX_TCP_PORT
  ) {
    throw new Error(`Invalid port: ${String(requestedPort)}`);
  }
  if (typeof config.holdDataFolder !== 'function') {
    throw new Error('holdDataFolder is required to start the engine');
  }
  const dashboardBaseUrl = config.dashboardBaseUrl;
  if (typeof dashboardBaseUrl !== 'string' || !dashboardBaseUrl.trim()) {
    throw new Error('dashboardBaseUrl is required to start the engine');
  }
  let parsedDashboardUrl: URL;
  try {
    parsedDashboardUrl = new URL(dashboardBaseUrl);
  } catch (err) {
    throw new Error(`Invalid dashboardBaseUrl: ${dashboardBaseUrl}`, { cause: err });
  }
  if (parsedDashboardUrl.protocol !== 'http:' && parsedDashboardUrl.protocol !== 'https:') {
    throw new Error(`dashboardBaseUrl must use http or https: ${dashboardBaseUrl}`);
  }
  const engineVersion = config.engineVersion ?? '2.0.4';

  const hold = config.holdDataFolder(dataDir);
  if (activeDaemonFolders.has(hold.canonicalDir)) {
    throw new EngineFolderLockedError(dataDir);
  }
  activeDaemonFolders.add(hold.canonicalDir);

  const unwind: Array<() => Promise<void> | void> = [];
  let store: Store | null = null;
  let server: LoopbackHttpServer | null = null;
  try {
    // 1. limits (plus policy and unlock holders)
    const policy = await createPolicyStore(dataDir, nowMs);
    const resolvedLimits = await policy.transact(async (current, writePolicy) => {
      let loaded: ResolvedLimits;
      try {
        loaded = await loadLimitsFromDataDir(dataDir, current.approved_limit_raises);
      } catch (err) {
        const filePath = join(dataDir, 'limits.yaml');
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Damaged limits file ${filePath}: ${detail}. Repair or remove the invalid entry before starting the engine.`,
          { cause: err },
        );
      }
      try {
        const reconciled = await reconcileApprovedLimitRaises(
          dataDir,
          current,
          writePolicy,
          loaded,
        );
        return { write: false, result: reconciled };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Cannot write policy file ${policy.filePath}: ${detail}. Repair permissions before starting the engine.`,
          { cause: err },
        );
      }
    });
    const allowedOrigins = [...(config.allowedOrigins ?? [])];
    if (!allowedOrigins.includes(parsedDashboardUrl.origin)) {
      allowedOrigins.push(parsedDashboardUrl.origin);
    }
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
    unwind.push(async () => {
      if (!store) return;
      const s = store;
      store = null;
      await s.close();
    });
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
    const queue: Queue = await runStartupStage('queue', () =>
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
    unwind.push(() => queue.stop());

    // 8. verbs
    const verbs: Verbs = await runStartupStage('verbs', () =>
      config.deps.createVerbs({
        store: openedStore,
        models,
        limits: resolvedLimits.values,
        connectorRegistry: config.deps.connectorRegistry,
        freshness: queue,
        nowMs,
      }),
    );

    // 9. settings
    const tokens = createTokenManager(credentials, nowMs);
    const failedBackgroundParts = new Set<BackgroundStartPart>();
    const getHealth = (): HealthResponse => {
      const failed = [...failedBackgroundParts];
      const health: HealthResponse & { readonly failed_parts?: readonly BackgroundStartPart[] } = {
        status:
          store === null || failed.length > 0 ? 'degraded' : readyForReads ? 'ok' : 'starting',
        ready_for_reads: readyForReads && store !== null,
        engine_version: engineVersion,
        uptime_ms: Math.max(0, nowMs() - startedAt),
        pid: process.pid,
        started_at: startedAt,
        ...(failed.length > 0 ? { failed_parts: failed } : {}),
      };
      return health;
    };

    let stopFn: () => Promise<void> = async () => {};
    const requestRestart = (): Promise<void> | void => {
      if (config.restart) return config.restart();
      setImmediate(() => {
        void stopFn()
          .catch((err) => {
            console.error('[olympus-engine] shutdown error during restart:', err);
          })
          .finally(() => process.exit(0));
      });
    };

    let builtGate: Gate | null = null;
    let builtStatusParts: StatusParts | null = null;
    const settings = createEngineSettingsExecutor({
      dataDir,
      dashboardBaseUrl,
      homeDir: config.homeDir,
      isHeadlessSession: config.isHeadlessSession,
      engineVersion,
      limits: resolvedLimits,
      policy,
      tokens,
      unlock,
      queue,
      models,
      store: openedStore,
      elevatedScope,
      extractors,
      connectorRegistry: config.deps.connectorRegistry,
      getGate: () => {
        if (!builtGate) throw new EngineApiError('engine_unavailable', 'Gate not initialized');
        return builtGate;
      },
      getStatusParts: () => {
        if (!builtStatusParts) {
          throw new EngineApiError('engine_unavailable', 'Status parts not initialized');
        }
        return builtStatusParts;
      },
      getHealth,
      getPort: () => server?.port ?? requestedPort,
      isStoreOpen: () => store !== null,
      getFailedBackgroundParts: () => [...failedBackgroundParts],
      requestRestart,
    });

    // 10. executors and sign-in door
    const executorDeps: EngineExecutorsDeps = {
      dataDir,
      host,
      port: requestedPort,
      dashboardBaseUrl,
      limits: resolvedLimits.values,
      credentials,
      store: openedStore,
      models,
      elevatedScope,
      connectorRegistry: config.deps.connectorRegistry,
      queue,
      verbs,
      policy,
      nowMs,
    };
    const { executors: extraExecutors, signInDoor } = await runStartupStage(
      'executors',
      async () => {
        const bundle = await config.deps.createExecutors(executorDeps);
        if (
          !bundle ||
          !Array.isArray(bundle.executors) ||
          !bundle.signInDoor ||
          typeof bundle.signInDoor.openSignIn !== 'function' ||
          typeof bundle.signInDoor.completeCallback !== 'function' ||
          typeof bundle.signInDoor.storeSecret !== 'function'
        ) {
          throw new Error('createExecutors must return executors and SignInDoor');
        }
        return bundle;
      },
    );

    // 11. gate
    const connectorsBySource = new Map<string, Connector>();
    for (const c of config.deps.queue.deps.connectors ?? []) {
      connectorsBySource.set(c.descriptor.sourceId, c);
    }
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
        fetchOriginal: (rec) =>
          fetchOriginalForItem(
            {
              store: openedStore,
              credentials,
              connectorRegistry: config.deps.connectorRegistry,
              connectorsBySource,
              limits: resolvedLimits.values,
              dataDir,
              nowMs,
            },
            rec,
          ),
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
          const parsed = new URL(candidate);
          allowed.add(parsed.host.toLowerCase());
          if (!parsed.port) {
            const defPort = parsed.protocol === 'https:' ? '443' : '80';
            allowed.add(`${parsed.hostname.toLowerCase()}:${defPort}`);
          }
        } catch {
          // Ignore malformed configured origin entries.
        }
      }
      return allowed.has(trimmed);
    };

    const diagnostics =
      config.diagnosticLog === true ? createDiagnosticLogger({ dataDir }) : undefined;

    const router = createEngineRouter({
      gate,
      ingest,
      signInDoor,
      tokens,
      unlock,
      limits: resolvedLimits.values,
      limitsResponse: {
        engine_version: engineVersion,
        limits: resolvedLimits.entries,
        registered_sources: config.deps.connectorRegistry.listSourceIds(),
      },
      getHealth,
      isAllowedHost,
      diagnostics,
      dashboardHandler: config.dashboardHandler,
    });

    server = await startLoopbackHttpServer(host, requestedPort, router);
    unwind.push(async () => {
      if (!server) return;
      const srv = server;
      server = null;
      await srv.close();
    });
    const localOrigin = `http://localhost:${server.port}`;
    if (!allowedOrigins.includes(localOrigin)) allowedOrigins.push(localOrigin);
    const loopbackOrigin = `http://127.0.0.1:${server.port}`;
    if (!allowedOrigins.includes(loopbackOrigin)) allowedOrigins.push(loopbackOrigin);
    readyForReads = true;

    // Background work starts ONLY after HTTP reads are live (P16).
    let stopped = false;
    const startBackground = (
      part: BackgroundStartPart,
      start: () => Promise<void>,
    ): Promise<void> => {
      const task = Promise.resolve().then(async () => {
        if (stopped) return;
        await start();
      });
      // Report failure immediately via closed code only (never error text); stop() still awaits task.
      task.catch(() => {
        failedBackgroundParts.add(part);
        console.error(`[olympus-engine] background start failed: ${part}`);
      });
      return task;
    };
    const bgStarted = startBackground('queue', async () => {
      await ensureSecondaryOAuthParts(openedStore, config.deps.connectorRegistry.descriptors);
      await queue.start();
    });

    let stopPromise: Promise<void> | null = null;
    let onSignal: (() => void) | null = null;
    const stop = (): Promise<void> => {
      if (stopPromise) return stopPromise;
      stopped = true;
      readyForReads = false;
      stopPromise = (async () => {
        const errors: unknown[] = [];
        const runStep = async (fn: () => Promise<void> | void): Promise<void> => {
          try {
            await fn();
          } catch (err) {
            errors.push(err);
          }
        };
        try {
          if (onSignal) {
            process.off('SIGTERM', onSignal);
            process.off('SIGINT', onSignal);
            onSignal = null;
          }
          if (server) {
            const srv = server;
            server = null;
            await runStep(() => srv.close());
          }
          await runStep(() => bgStarted);
          await runStep(() => queue.stop());
          if (diagnostics) {
            await runStep(() => diagnostics.flush());
          }
          if (store) {
            const s = store;
            store = null;
            await runStep(() => s.close());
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
            console.error('[olympus-engine] shutdown error on signal:', err);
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
      queue,
      getLimits: () => resolvedLimits,
      createConnectorContext: (input: EngineConnectorContextInput): EngineConnectorContext => ({
        ...input,
        limits: resolvedLimits.values,
      }),
      getHealth,
      stop,
    };
  } catch (err) {
    const errors: unknown[] = [err];
    for (let i = unwind.length - 1; i >= 0; i -= 1) {
      try {
        await unwind[i]!();
      } catch (cleanupErr) {
        errors.push(cleanupErr);
      }
    }
    activeDaemonFolders.delete(hold.canonicalDir);
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, `Engine startup failed with ${errors.length} errors`);
  }
}
