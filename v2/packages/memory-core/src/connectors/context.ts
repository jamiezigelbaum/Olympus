// Spine-supplied ConnectorContext factory (Plan 9, freeze review B, Amendments 8, 17, 18, 21).

import type { ChildProcess } from 'node:child_process';
import { accountHelperFolder } from '../account-files.ts';
import type {
  ConnectorContext,
  ConnectorHttpResponse,
  ConnectorLocal,
  SourceCostModel,
  SourceDescriptor,
  SourcePartDescriptor,
} from '../contracts/connector.ts';
import type { CredentialStore } from '../contracts/credential-store.ts';
import type { Store } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { type Account, createPrivateReadScope, type ReadScope } from '../types.ts';
import type { HelperTable } from './helpers.ts';
import { createConnectorHttp } from './http.ts';
import { commitNormalizedBatch, hashExternalItemId } from './ingest.ts';
import { createConnectorLocal } from './local-files.ts';
import { createCustomSessionStore } from './oauth.ts';
import { createSpendGuard, type SpendGuard, type SpendReservation, utcDayString } from './spend.ts';

export { utcDayString };

export interface CreateConnectorContextOptions {
  readonly store: Store;
  readonly account: Account;
  readonly descriptor: SourceDescriptor;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly signal: AbortSignal;
  readonly part?: SourcePartDescriptor;
  readonly nowMs?: () => number;
  readonly readScope?: ReadScope;
  readonly convCache?: Map<string, string>;
  readonly folderCache?: Map<string, string>;
  readonly spendGuard?: SpendGuard;
  readonly trackedWrite?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly onEmit?: () => void;
  readonly dataDir?: string;
  readonly localRoot?: string;
  readonly helpers?: HelperTable;
  readonly beforeHelperAction?: (
    accountId: string,
    helper: string,
    action: string,
  ) => Promise<void>;
  readonly onDetachedHelper?: (child: ChildProcess) => void;
}

export async function isDailySpendCapReached(
  store: Store,
  costModel: SourceCostModel,
  limits: Limits,
  nowMs: number,
  spendGuard?: SpendGuard,
): Promise<boolean> {
  if (spendGuard) return spendGuard.isCapReached(store, costModel, limits, nowMs);
  if (costModel.kind !== 'metered' || !costModel.daily_cap_limit_name) return false;
  const spent = await store.getDailySpending(costModel.bucket, utcDayString(nowMs));
  return spent.total_microusd >= limits[costModel.daily_cap_limit_name];
}

function unconfiguredLocal(): ConnectorLocal {
  const fail = async () => ({
    outcome: 'item_bad' as const,
    message: 'local helper folder not configured',
  });
  return Object.freeze({ list: fail, read: fail, remove: fail, run: fail });
}

export function createManagedConnectorContext(opts: CreateConnectorContextOptions): {
  readonly ctx: ConnectorContext;
  readonly releasePendingSpend: () => void;
} {
  const nowMs = opts.nowMs ?? Date.now;
  const limits = Object.isFrozen(opts.limits) ? opts.limits : Object.freeze({ ...opts.limits });
  const scope = opts.readScope ?? createPrivateReadScope('connector-known');
  const convCache = opts.convCache ?? new Map<string, string>();
  const folderCache = opts.folderCache ?? new Map<string, string>();
  const spendGuard = opts.spendGuard ?? createSpendGuard();
  const pendingSpend: SpendReservation[] = [];
  const part =
    opts.part ??
    opts.descriptor.parts.find((p) => p.partId === opts.account.part) ??
    opts.descriptor.parts[0];
  const costModel: SourceCostModel = part?.costModel ?? { kind: 'free' };

  const localRoot =
    opts.localRoot ??
    (opts.dataDir ? accountHelperFolder(opts.dataDir, opts.account.id) : undefined);

  const rawHttp = createConnectorHttp({
    accountId: opts.account.id,
    auth: opts.descriptor.auth,
    httpSpec: opts.descriptor.http,
    credentialStore: opts.credentialStore,
    limits,
    signal: opts.signal,
    nowMs,
  });

  async function http(req: Parameters<typeof rawHttp>[0]): Promise<ConnectorHttpResponse> {
    const slot = await spendGuard.tryReserve(opts.store, costModel, limits, nowMs());
    if (!slot.allowed) {
      return {
        outcome: 'rate_limited',
        status: 429,
        retryAfterMs: null,
        message: 'Daily spend cap reached',
      };
    }
    try {
      const res = await rawHttp(req);
      if (res.outcome === 'ok' && slot.reservation) {
        pendingSpend.push(slot.reservation);
      } else {
        slot.reservation?.release();
      }
      return res;
    } catch (err) {
      slot.reservation?.release();
      throw err;
    }
  }

  const local: ConnectorLocal | undefined = opts.descriptor.local
    ? localRoot
      ? createConnectorLocal({
          accountId: opts.account.id,
          localSpec: opts.descriptor.local,
          rootDir: localRoot,
          store: opts.store,
          limits,
          signal: opts.signal,
          helpers: opts.helpers,
          beforeAction: opts.beforeHelperAction,
          onDetachedStart: opts.onDetachedHelper,
        })
      : unconfiguredLocal()
    : undefined;

  const ctx: ConnectorContext = {
    accountId: opts.account.id,
    sourceId: opts.descriptor.sourceId,
    partId: opts.account.part,
    signal: opts.signal,
    limits,
    nowMs,
    http,
    async getCursor() {
      const fresh = await opts.store.getAccount(opts.account.id);
      try {
        const parsed = JSON.parse(fresh?.cursor_json ?? opts.account.cursor_json) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
      } catch {
        return {};
      }
    },
    isKnownExternalId: async (externalId) =>
      (await opts.store.getItem(scope, hashExternalItemId(opts.account.id, externalId))) !== null,
    async emit(batch) {
      const res = await commitNormalizedBatch(batch, {
        store: opts.store,
        limits,
        accountId: opts.account.id,
        source: opts.descriptor.sourceId,
        defaultPart: opts.account.part,
        mode: 'connector',
        readScope: scope,
        convCache,
        folderCache,
        trackedWrite: opts.trackedWrite,
        onEmit: opts.onEmit,
        dataDir: opts.dataDir,
        localRoot,
        localSpec: opts.descriptor.local,
      });
      if (res.validationFailed) {
        const first = res.errors?.[0];
        throw new Error(
          first ? `Invalid batch (${first.external_id}): ${first.message}` : 'Invalid batch',
        );
      }
      return { accepted: res.accepted };
    },
    recordSpend: async (entry) => {
      await spendGuard.recordAndRelease(
        opts.store,
        entry,
        utcDayString(nowMs()),
        pendingSpend,
        opts.trackedWrite,
      );
    },
    ...(opts.descriptor.auth.kind === 'custom_session'
      ? { sessionStore: createCustomSessionStore(opts.credentialStore, opts.account.id) }
      : {}),
    ...(local ? { local } : {}),
  };

  return {
    ctx: Object.freeze(ctx),
    releasePendingSpend() {
      for (const r of pendingSpend.splice(0)) r.release();
    },
  };
}

export function createConnectorContext(opts: CreateConnectorContextOptions): ConnectorContext {
  return createManagedConnectorContext(opts).ctx;
}
