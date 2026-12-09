// Spine-supplied ConnectorContext factory (Plan 9, freeze review B, Amendments 8, 17, 18, 21, 34).

import type { ChildProcess } from 'node:child_process';
import type {
  ConnectorContext,
  ConnectorHttpRequest,
  ConnectorHttpResponse,
  ConnectorLocal,
  CustomSessionStore,
  SourceCostModel,
  SourceDescriptor,
  SourcePartDescriptor,
} from '../contracts/connector.ts';
import type { CredentialStore } from '../contracts/credential-store.ts';
import type { Store } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { type Account, createPrivateReadScope, type ReadScope } from '../types.ts';
import type { HelperTable } from './helpers.ts';
import { createConnectorHttpDetailed } from './http.ts';
import { commitNormalizedBatch, hashExternalItemId, InvalidBatchError } from './ingest.ts';
import { createConnectorLocal } from './local-files.ts';
import { createCustomSessionStore } from './oauth.ts';
import {
  createSpendGuard,
  resolveBilledSpend,
  type SpendGuard,
  utcDayString,
  validateRequestSpend,
} from './spend.ts';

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
  readonly spendGuard?: SpendGuard;
  readonly isOpen?: () => boolean;
  readonly onEmit?: () => void;
  readonly dataDir?: string;
  readonly helpers?: HelperTable;
  readonly beforeHelperAction?: (
    accountId: string,
    helper: string,
    action: string,
  ) => Promise<void>;
  readonly onDetachedHelper?: (child: ChildProcess) => void;
  readonly local?: ConnectorLocal;
  readonly sessionStore?: CustomSessionStore;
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

export function unconfiguredLocal(isOpen?: () => boolean): ConnectorLocal {
  const fail = async () => {
    if (isOpen && !isOpen()) throw new Error('Connector context is closed');
    return {
      outcome: 'item_bad' as const,
      message: 'local helper folder not configured',
    };
  };
  return Object.freeze({ list: fail, read: fail, remove: fail, run: fail });
}

export function createConnectorContext(opts: CreateConnectorContextOptions): ConnectorContext {
  const nowMs = opts.nowMs ?? Date.now;
  const limits = Object.isFrozen(opts.limits) ? opts.limits : Object.freeze({ ...opts.limits });
  const scope = opts.readScope ?? createPrivateReadScope('connector-known');
  const spendGuard = opts.spendGuard ?? createSpendGuard();
  const assertOpen = (): void => {
    if (opts.isOpen && !opts.isOpen()) throw new Error('Connector context is closed');
  };
  const part =
    opts.part ??
    opts.descriptor.parts.find((p) => p.partId === opts.account.part) ??
    opts.descriptor.parts[0];
  const costModel: SourceCostModel = part?.costModel ?? { kind: 'free' };

  const rawHttp = createConnectorHttpDetailed({
    accountId: opts.account.id,
    auth: opts.descriptor.auth,
    httpSpec: opts.descriptor.http,
    credentialStore: opts.credentialStore,
    limits,
    signal: opts.signal,
    nowMs,
    maxBytes: limits.EXTRACT_MAX_FILE_BYTES,
  });

  async function http(req: ConnectorHttpRequest): Promise<ConnectorHttpResponse> {
    assertOpen();
    if (costModel.kind !== 'metered') return (await rawHttp(req)).response;
    const spendErr = validateRequestSpend(req.spend);
    if (spendErr !== null) return { outcome: 'item_bad', status: 0, message: spendErr };
    const spend = req.spend!;
    const slot = await spendGuard.tryHold(
      opts.store,
      costModel,
      limits,
      nowMs(),
      spend.max_cost_microusd,
      opts.isOpen,
    );
    if (!slot.allowed) {
      return {
        outcome: 'rate_limited',
        status: 429,
        retryAfterMs: null,
        message: 'Daily spend cap reached',
      };
    }
    let settled = false;
    try {
      const { response, oversizedSuccess } = await rawHttp(req);
      const booking =
        response.outcome === 'ok'
          ? resolveBilledSpend(spend, response)
          : oversizedSuccess
            ? { units: 0, cost_microusd: spend.max_cost_microusd }
            : null;
      settled = true;
      await slot.hold.settle(booking);
      return response;
    } finally {
      if (!settled) await slot.hold.settle(null);
    }
  }

  const local: ConnectorLocal | undefined = opts.descriptor.local
    ? (opts.local ??
      (opts.dataDir
        ? createConnectorLocal({
            accountId: opts.account.id,
            localSpec: opts.descriptor.local,
            dataDir: opts.dataDir,
            store: opts.store,
            limits,
            signal: opts.signal,
            helpers: opts.helpers,
            beforeAction: opts.beforeHelperAction,
            onDetachedStart: opts.onDetachedHelper,
            isOpen: opts.isOpen,
          })
        : unconfiguredLocal(opts.isOpen)))
    : undefined;
  const sessionStore: CustomSessionStore | undefined =
    opts.descriptor.auth.kind === 'custom_session'
      ? (opts.sessionStore ??
        createCustomSessionStore(opts.credentialStore, opts.account.id, opts.isOpen))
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
      assertOpen();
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
    isKnownExternalId: async (externalId) => {
      assertOpen();
      return (
        (await opts.store.getItem(scope, hashExternalItemId(opts.account.id, externalId))) !== null
      );
    },
    async emit(batch) {
      assertOpen();
      const res = await commitNormalizedBatch(batch, {
        store: opts.store,
        limits,
        accountId: opts.account.id,
        source: opts.descriptor.sourceId,
        defaultPart: opts.account.part,
        mode: 'connector',
        readScope: scope,
        onEmit: opts.onEmit,
        dataDir: opts.dataDir,
        localSpec: opts.descriptor.local,
      });
      if (res.validationFailed) {
        const first = res.errors?.[0];
        throw new InvalidBatchError(
          first ? `Invalid batch (${first.external_id}): ${first.message}` : 'Invalid batch',
        );
      }
      return { accepted: res.accepted };
    },
    ...(sessionStore ? { sessionStore } : {}),
    ...(local ? { local } : {}),
  };

  return Object.freeze(ctx);
}
