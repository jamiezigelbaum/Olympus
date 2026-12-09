// Single engine daemon lifecycle (Plan 11.8, P16, P21, R27, freeze review D/F, Wall 3).
// Loads limits once, composes Store -> Models -> Scope -> Queue -> Verbs -> Settings -> Gate,
// serves reads before background work starts, and stops cleanly on SIGTERM.

import { isAbsolute, join } from 'node:path';
import {
  loadLimitsFromDataDir,
  type ModelRouter,
  type Queue,
  type ResolvedLimits,
  type Store,
  type Verbs,
} from '@olympus/memory-core';
import type { HealthResponse } from './api-types.ts';
import type {
  EngineConnectorContext,
  EngineConnectorContextInput,
  EngineDependencies,
  HoldDataFolder,
} from './deps.ts';
import { type LoopbackHttpServer, startLoopbackHttpServer } from './http-server.ts';
import { createPolicyStore, type PolicyStore, reconcileApprovedLimitRaises } from './policy.ts';
import { createEngineRouter } from './routes.ts';
import { createEngineSettingsExecutor } from './settings.ts';
import { createTokenManager, type TokenManager } from './tokens.ts';
import { createUnlockManager, type PasskeyVerifier, type UnlockManager } from './unlock.ts';

const MAX_TCP_PORT = 65_535; // number-ok: TCP port ceiling

export interface EngineDaemonConfig {
  readonly dataDir: string;
  readonly host: string;
  readonly port: number;
  readonly holdDataFolder: HoldDataFolder;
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
  const engineVersion = config.engineVersion ?? '2.0.0-alpha.0';

  const folderHold = config.holdDataFolder(dataDir);
  let store: Store | null = null;
  let server: LoopbackHttpServer | null = null;
  try {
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
    const unlock = await createUnlockManager({
      dataDir,
      limits: resolvedLimits.values,
      allowedOrigins,
      verifier: config.passkeyVerifier,
      nowMs,
    });

    store = await config.deps.openStore(resolvedLimits.values);
    let readyForReads = false;

    const models: ModelRouter = await config.deps.createModels(resolvedLimits.values);

    // Wall 3 startup order: scope -> queue -> verbs -> settings -> gate.
    const elevatedScope = config.deps.gate.mintEngineBackgroundReadScope();
    config.deps.onBackgroundScope?.(elevatedScope);

    const queue: Queue = config.deps.queue.createQueue({
      ...config.deps.queue.deps,
      store,
      models,
      connectorRegistry: config.deps.connectorRegistry,
      credentialStore: config.deps.credentials,
      limits: resolvedLimits.values,
      elevatedScope,
      nowMs,
    });

    const verbs: Verbs = config.deps.createVerbs({
      ...config.deps.verbsOptions,
      store,
      models,
      limits: resolvedLimits.values,
      connectorRegistry: config.deps.connectorRegistry,
      freshness: queue,
      nowMs,
    });

    const tokens = createTokenManager(config.deps.credentials, nowMs);

    const getHealth = (): HealthResponse => ({
      status: readyForReads && store !== null ? 'ok' : store === null ? 'degraded' : 'starting',
      ready_for_reads: readyForReads && store !== null,
      engine_version: engineVersion,
      uptime_ms: Math.max(0, nowMs() - startedAt),
      pid: process.pid,
      started_at: startedAt,
    });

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

    const settings = createEngineSettingsExecutor({
      dataDir,
      homeDir: config.homeDir,
      engineVersion,
      limits: resolvedLimits,
      policy,
      tokens,
      unlock,
      queue,
      models,
      statusParts: config.deps.statusParts,
      getHealth,
      getPort: () => server?.port ?? requestedPort,
      isStoreOpen: () => store !== null,
      inspectUnsandboxedShell: config.deps.inspectUnsandboxedShell,
      requestRestart,
    });

    const gate = config.deps.gate.createGate({
      verbs,
      policy,
      settings,
      limits: resolvedLimits.values,
      nowMs,
    });

    const router = createEngineRouter({
      gate,
      ingest: config.deps.ingest,
      tokens,
      unlock,
      limits: resolvedLimits.values,
      getHealth,
    });

    server = await startLoopbackHttpServer(host, requestedPort, router);
    const localOrigin = `http://localhost:${server.port}`;
    if (!allowedOrigins.includes(localOrigin)) allowedOrigins.push(localOrigin);
    readyForReads = true;

    // Background queue work starts ONLY after HTTP reads are live (P16).
    let stopped = false;
    const bgStarted = Promise.resolve().then(async () => {
      if (stopped) return;
      await queue.start();
    });
    // Mark rejections handled while running; stop() awaits bgStarted so no error is lost.
    bgStarted.catch(() => {});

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
        if (store) {
          const s = store;
          store = null;
          await runStep(() => s.close());
        }
        await runStep(() => folderHold.release());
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
    const runCleanup = async (fn: () => Promise<void> | void): Promise<void> => {
      try {
        await fn();
      } catch (cleanupErr) {
        errors.push(cleanupErr);
      }
    };
    if (server) {
      const srv = server;
      server = null;
      await runCleanup(() => srv.close());
    }
    if (store) {
      const s = store;
      store = null;
      await runCleanup(() => s.close());
    }
    await runCleanup(() => folderHold.release());
    if (errors.length === 1) throw errors[0];
    throw new AggregateError(errors, `Engine startup failed with ${errors.length} errors`);
  }
}
