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
import { type Account, createPrivateReadScope, type ReadScope, type SyncMode } from '../types.ts';
import type { HelperTable } from './helpers.ts';
import { createConnectorHttpDetailed } from './http.ts';
import { commitNormalizedBatch, hashExternalItemId, InvalidBatchError } from './ingest.ts';
import { createConnectorLocal } from './local-files.ts';
import { createCustomSessionStore, resolveCredentialAccountId } from './oauth.ts';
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
  readonly pending?: boolean;
  readonly nowMs?: () => number;
  readonly readScope?: ReadScope;
  readonly spendGuard?: SpendGuard;
  readonly onEmit?: () => void;
  readonly dataDir?: string;
  readonly helpers?: HelperTable;
  readonly beforeHelperAction?: (
    accountId: string,
    helper: string,
    action: string,
  ) => Promise<void>;
  readonly onDetachedHelper?: (child: ChildProcess) => void;
}

export const DAILY_SPEND_CAP_MESSAGE = 'Daily spend cap reached';

function msUntilNextUtcDay(nowMs: number): number {
  const d = new Date(nowMs);
  return Math.max(1, Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - nowMs);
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

export function unconfiguredLocal(): ConnectorLocal {
  const fail = async () => ({
    outcome: 'item_bad' as const,
    message: 'local helper folder not configured',
  });
  return Object.freeze({ list: fail, read: fail, remove: fail, run: fail });
}

const refusePendingDoor = async (): Promise<never> => {
  throw new Error('Pending account context cannot read or write store account state');
};
const PENDING_ACCOUNT_DOORS = Object.freeze({
  getCursor: refusePendingDoor,
  isKnownExternalId: refusePendingDoor,
  getFolderSyncMode: refusePendingDoor,
  emit: refusePendingDoor,
});

function folderExternalIdCandidates(folderExternalId: string): string[] {
  const trimmed = folderExternalId.trim();
  if (!trimmed) return [];
  if (!trimmed.startsWith('/')) return [trimmed];
  const norm = trimmed.replace(/\/+/g, '/').replace(/\/$/, '');
  if (!norm) return [];
  const segs = norm.slice(1).split('/').filter(Boolean);
  const out: string[] = [];
  for (let i = segs.length; i >= 1; i -= 1) {
    out.push(`/${segs.slice(0, i).join('/')}`);
  }
  return out;
}

export function createConnectorContext(opts: CreateConnectorContextOptions): ConnectorContext {
  const nowMs = opts.nowMs ?? Date.now;
  const limits = Object.isFrozen(opts.limits) ? opts.limits : Object.freeze({ ...opts.limits });
  const scope = opts.readScope ?? createPrivateReadScope('connector-known');
  const spendGuard = opts.spendGuard ?? createSpendGuard();
  const part =
    opts.part ??
    opts.descriptor.parts.find((p) => p.partId === opts.account.part) ??
    opts.descriptor.parts[0];
  const costModel: SourceCostModel = part?.costModel ?? { kind: 'free' };

  const credentialAccountId = opts.pending
    ? opts.account.id
    : resolveCredentialAccountId(opts.account);
  const rawHttp = createConnectorHttpDetailed({
    accountId: credentialAccountId,
    auth:
      opts.pending && opts.descriptor.auth.kind !== 'api_key'
        ? { kind: 'none' }
        : opts.descriptor.auth,
    httpSpec: opts.descriptor.http,
    credentialStore: opts.credentialStore,
    limits,
    signal: opts.signal,
    nowMs,
    maxBytes: limits.EXTRACT_MAX_FILE_BYTES,
  });

  async function http(req: ConnectorHttpRequest): Promise<ConnectorHttpResponse> {
    if (costModel.kind !== 'metered') return (await rawHttp(req)).response;
    const spendErr = validateRequestSpend(req.spend);
    if (spendErr !== null) return { outcome: 'item_bad', status: 0, message: spendErr };
    const spend = req.spend!;
    const now = nowMs();
    const slot = await spendGuard.tryHold(
      opts.store,
      costModel,
      limits,
      now,
      spend.max_cost_microusd,
    );
    if (!slot.allowed) {
      return {
        outcome: 'rate_limited',
        status: 429,
        retryAfterMs: msUntilNextUtcDay(now),
        message: DAILY_SPEND_CAP_MESSAGE,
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
    ? opts.dataDir
      ? createConnectorLocal({
          accountId: opts.account.id,
          localSpec: opts.descriptor.local,
          dataDir: opts.dataDir,
          store: opts.pending ? undefined : opts.store,
          configJson: opts.pending ? opts.account.config_json : undefined,
          limits,
          signal: opts.signal,
          helpers: opts.helpers,
          beforeAction: opts.beforeHelperAction,
          onDetachedStart: opts.onDetachedHelper,
        })
      : unconfiguredLocal()
    : undefined;
  const sessionStore: CustomSessionStore | undefined =
    opts.descriptor.auth.kind === 'custom_session'
      ? createCustomSessionStore(opts.credentialStore, opts.account.id)
      : undefined;
  const folderModeCache = new Map<string, SyncMode | null>();
  const accountDoors = opts.pending
    ? PENDING_ACCOUNT_DOORS
    : {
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
        isKnownExternalId: async (externalId: string) =>
          (await opts.store.getItem(scope, hashExternalItemId(opts.account.id, externalId))) !==
          null,
        async getFolderSyncMode(folderExternalId: string): Promise<SyncMode | null> {
          const cached = folderModeCache.get(folderExternalId);
          if (cached !== undefined) return cached;
          const resolver = opts.store.resolveFolderSyncModesByExternalId;
          if (!resolver) {
            folderModeCache.set(folderExternalId, null);
            return null;
          }
          const candidates = folderExternalIdCandidates(folderExternalId);
          if (candidates.length === 0) {
            folderModeCache.set(folderExternalId, null);
            return null;
          }
          const map = await resolver(opts.account.id, candidates);
          let resolved: SyncMode | null = null;
          for (const cand of candidates) {
            const mode = map.get(cand);
            if (mode !== undefined) {
              resolved = mode;
              break;
            }
          }
          if (folderModeCache.size > 4096) folderModeCache.clear();
          folderModeCache.set(folderExternalId, resolved);
          return resolved;
        },
        async emit(batch: Parameters<ConnectorContext['emit']>[0]) {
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
          if (batch.folders && batch.folders.length > 0) folderModeCache.clear();
          return { accepted: res.accepted };
        },
      };

  const ctx: ConnectorContext = {
    accountId: opts.account.id,
    sourceId: opts.descriptor.sourceId,
    partId: opts.account.part,
    signal: opts.signal,
    limits,
    nowMs,
    http,
    ...accountDoors,
    ...(sessionStore ? { sessionStore } : {}),
    ...(local ? { local } : {}),
  };

  return Object.freeze(ctx);
}
