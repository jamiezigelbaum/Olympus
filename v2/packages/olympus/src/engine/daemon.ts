// Single engine daemon lifecycle (Plan 11.8, P16, P21, R27, freeze review D/F, Wall 3).
// Loads limits once, composes Store -> Models -> Scope -> Queue -> Verbs -> Settings -> Gate,
// serves reads before background work starts, and stops cleanly on SIGTERM.

import { homedir } from 'node:os';
import { join } from 'node:path';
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
} from './deps.ts';
import { type LoopbackHttpServer, startLoopbackHttpServer } from './http-server.ts';
import { createPolicyStore, type PolicyStore } from './policy.ts';
import { createEngineRouter } from './routes.ts';
import { createEngineSettingsExecutor } from './settings.ts';
import { createTokenManager, type TokenManager } from './tokens.ts';
import { createUnlockManager, type PasskeyVerifier, type UnlockManager } from './unlock.ts';

export const DEFAULT_ENGINE_PORT = 41_900; // number-ok: default loopback port when OLYMPUS_PORT unset
const MAX_TCP_PORT = 65_535; // number-ok: TCP port ceiling

export interface EngineDaemonConfig {
  readonly dataDir?: string;
  readonly port?: number;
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

export function resolveEngineDataDir(explicit?: string): string {
  return explicit ?? process.env.OLYMPUS_DATA_DIR ?? join(homedir(), '.olympus');
}

export function resolveEnginePort(explicit?: number): number {
  const val =
    explicit !== undefined
      ? explicit
      : process.env.OLYMPUS_PORT
        ? Number(process.env.OLYMPUS_PORT)
        : DEFAULT_ENGINE_PORT;
  if (!Number.isInteger(val) || val < 0 || val > MAX_TCP_PORT) {
    throw new Error(`Invalid port: ${String(val)}`);
  }
  return val;
}

export async function startEngineDaemon(config: EngineDaemonConfig): Promise<EngineDaemon> {
  const nowMs = config.nowMs ?? Date.now;
  const startedAt = nowMs();
  const dataDir = resolveEngineDataDir(config.dataDir);
  const requestedPort = resolveEnginePort(config.port);
  const engineVersion = config.engineVersion ?? '2.0.0-alpha.0';

  const policy = await createPolicyStore(dataDir, nowMs);
  let resolvedLimits: ResolvedLimits;
  try {
    resolvedLimits = await loadLimitsFromDataDir(dataDir, policy.get().approved_limit_raises);
  } catch (err) {
    const filePath = join(dataDir, 'limits.yaml');
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Damaged limits file ${filePath}: ${detail}. Repair or remove the invalid entry before starting the engine.`,
      { cause: err },
    );
  }
  const allowedOrigins = [...(config.allowedOrigins ?? [])];
  const unlock = await createUnlockManager({
    dataDir,
    limits: resolvedLimits.values,
    allowedOrigins,
    verifier: config.passkeyVerifier,
    nowMs,
  });

  let store: Store | null = await config.deps.openStore(resolvedLimits.values);
  let readyForReads = false;
  let server: LoopbackHttpServer | null = null;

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
      void stopFn().finally(() => process.exit(0));
    });
  };

  const settings = createEngineSettingsExecutor({
    dataDir,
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

  server = await startLoopbackHttpServer(requestedPort, router);
  const localOrigin = `http://localhost:${server.port}`;
  if (!allowedOrigins.includes(localOrigin)) allowedOrigins.push(localOrigin);
  readyForReads = true;

  // Background queue work starts ONLY after HTTP reads are live (P16).
  let stopped = false;
  const bgStarted = Promise.resolve().then(async () => {
    if (stopped) return;
    await queue.start();
  });

  let stopPromise: Promise<void> | null = null;
  let onSignal: (() => void) | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    readyForReads = false;
    stopPromise = (async () => {
      if (onSignal) {
        process.off('SIGTERM', onSignal);
        process.off('SIGINT', onSignal);
      }
      await bgStarted.catch(() => {});
      await queue.stop();
      if (server) await server.close();
      if (store) {
        const s = store;
        store = null;
        await s.close();
      }
    })();
    return stopPromise;
  };
  stopFn = stop;

  if (config.installSignalHandlers) {
    onSignal = () => {
      void stop().finally(() => {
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
}
