// Single engine daemon lifecycle: opens store, composes Verbs/Queue factories, serves reads before background work, handles SIGTERM (Plan 11.8, P16, P21, R27, freeze review D/F, Amendment 2).
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  loadLimitsFromDataDir,
  type Queue,
  type ResolvedLimits,
  type Store,
  type Verbs,
} from '@olympus/memory-core';
import type { HealthResponse } from './api-types.ts';
import type { EngineDependencies } from './deps.ts';
import { startLoopbackHttpServer, type LoopbackHttpServer } from './http-server.ts';
import { createPolicyStore, type PolicyStore } from './policy.ts';
import { createCallWaitRegistry, createEngineRouter } from './routes.ts';
import { createTokenManager, type TokenManager } from './tokens.ts';
import { createUnlockManager, type PasskeyVerifier, type UnlockManager } from './unlock.ts';

export const DEFAULT_ENGINE_PORT = 41_900; // number-ok: default loopback port when OLYMPUS_PORT unset
const MAX_TCP_PORT = 65_535; // number-ok: TCP port ceiling

export interface EngineDaemonConfig {
  readonly dataDir?: string; readonly port?: number; readonly engineVersion?: string;
  readonly allowedOrigins?: readonly string[]; readonly passkeyVerifier?: PasskeyVerifier;
  readonly deps: EngineDependencies; readonly installSignalHandlers?: boolean; readonly nowMs?: () => number;
}
export interface EngineDaemon {
  readonly dataDir: string; readonly port: number; readonly url: string;
  readonly policy: PolicyStore; readonly tokens: TokenManager; readonly unlock: UnlockManager;
  readonly verbs: Verbs; readonly queue: Queue | null;
  getLimits(): ResolvedLimits; reloadLimits(): Promise<ResolvedLimits>;
  getHealth(): HealthResponse; stop(): Promise<void>;
}

export const resolveEngineDataDir = (explicit?: string): string =>
  explicit ?? process.env.OLYMPUS_DATA_DIR ?? join(homedir(), '.olympus');

export function resolveEnginePort(explicit?: number): number {
  const val = explicit !== undefined ? explicit : process.env.OLYMPUS_PORT ? Number(process.env.OLYMPUS_PORT) : DEFAULT_ENGINE_PORT;
  if (!Number.isInteger(val) || val < 0 || val > MAX_TCP_PORT) throw new Error(`Invalid port: ${String(val)}`);
  return val;
}

export async function startEngineDaemon(config: EngineDaemonConfig): Promise<EngineDaemon> {
  const nowMs = config.nowMs ?? Date.now;
  const startedAt = nowMs();
  const dataDir = resolveEngineDataDir(config.dataDir);
  const requestedPort = resolveEnginePort(config.port);
  const engineVersion = config.engineVersion ?? '2.0.0-alpha.0';

  const policy = await createPolicyStore(dataDir, nowMs);
  let resolvedLimits = await loadLimitsFromDataDir(dataDir, policy.get().approved_limit_raises);
  const reloadLimits = async (): Promise<ResolvedLimits> => {
    resolvedLimits = await loadLimitsFromDataDir(dataDir, policy.get().approved_limit_raises);
    return resolvedLimits;
  };

  let store: Store | null = await config.deps.openStore();
  let readyForReads = false;
  let server: LoopbackHttpServer | null = null;

  // Gate mints the single elevated read scope at start (freeze review D, Amendment 2).
  // Queue receives it via QueueDeps.elevatedScope; Verbs stays scope-per-call per L0's VerbsDeps.
  const elevatedScope = config.deps.gate.mintEngineBackgroundReadScope();
  config.deps.onBackgroundScope?.(elevatedScope);

  const queue: Queue | null = config.deps.queue
    ? config.deps.queue.createQueue({
        ...config.deps.queue.deps,
        store,
        models: config.deps.models,
        vectorIndex: config.deps.vectorIndex,
        connectorRegistry: config.deps.connectorRegistry,
        credentialStore: config.deps.credentials,
        limits: resolvedLimits.values,
        elevatedScope,
        nowMs,
      })
    : null;

  const verbs: Verbs = config.deps.createVerbs({
    ...config.deps.verbsOptions,
    store,
    vectorIndex: config.deps.vectorIndex,
    models: config.deps.models,
    limits: resolvedLimits.values,
    connectorRegistry: config.deps.connectorRegistry,
    ...(queue ? { freshness: queue } : {}),
    nowMs,
  });

  const tokens = createTokenManager(config.deps.credentials, nowMs);
  const allowedOrigins = [...(config.allowedOrigins ?? [])];
  const unlock = await createUnlockManager({ dataDir, getLimits: () => resolvedLimits.values, allowedOrigins, verifier: config.passkeyVerifier, nowMs });
  const waiter = createCallWaitRegistry(() => resolvedLimits.values.SURFACE_WAIT_BUDGET_MS, () => resolvedLimits.values.ASYNC_CALL_TTL_MS, nowMs);

  const getHealth = (): HealthResponse => ({
    status: readyForReads && store !== null ? 'ok' : store === null ? 'degraded' : 'starting',
    ready_for_reads: readyForReads && store !== null,
    engine_version: engineVersion, uptime_ms: Math.max(0, nowMs() - startedAt), pid: process.pid, started_at: startedAt,
  });

  const router = createEngineRouter({
    dataDir, engineVersion, deps: config.deps, verbs, queue, policy, tokens, unlock, waiter,
    getLimits: () => resolvedLimits, reloadLimits, getHealth,
    getPort: () => server?.port ?? requestedPort, isStoreOpen: () => store !== null, nowMs,
  });

  server = await startLoopbackHttpServer(requestedPort, router);
  const localOrigin = `http://localhost:${server.port}`;
  if (!allowedOrigins.includes(localOrigin)) allowedOrigins.push(localOrigin);
  readyForReads = true;

  // Background queue work starts ONLY after HTTP reads are live (P16).
  let stopped = false;
  const bgStarted = Promise.resolve().then(async () => {
    if (stopped || !queue) return;
    await queue.start();
  });

  let stopPromise: Promise<void> | null = null;
  let onSignal: (() => void) | null = null;
  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    stopped = true;
    readyForReads = false;
    stopPromise = (async () => {
      if (onSignal) { process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal); }
      await bgStarted.catch(() => {});
      await queue?.stop();
      waiter.clear();
      if (server) await server.close();
      if (store) { const s = store; store = null; await s.close(); }
    })();
    return stopPromise;
  };
  if (config.installSignalHandlers) {
    onSignal = () => { void stop(); };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  return { dataDir, port: server.port, url: server.url, policy, tokens, unlock, verbs, queue, getLimits: () => resolvedLimits, reloadLimits, getHealth, stop };
}
