// Spine-supplied ConnectorContext factory (Plan 9, freeze review B, Amendment 8).

import type {
  ConnectorContext,
  SourceCostModel,
  SourceDescriptor,
} from '../contracts/connector.ts';
import type { CredentialStore } from '../contracts/credential-store.ts';
import type { Store } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import { type Account, createPrivateReadScope, type ReadScope } from '../types.ts';
import { createConnectorHttp } from './http.ts';
import { commitNormalizedBatch, hashExternalItemId } from './ingest.ts';
import { createCustomSessionStore } from './oauth.ts';

export interface CreateConnectorContextOptions {
  readonly store: Store;
  readonly account: Account;
  readonly descriptor: SourceDescriptor;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly signal: AbortSignal;
  readonly nowMs?: () => number;
  readonly readScope?: ReadScope;
  readonly onEmit?: () => void;
}

export const utcDayString = (ms: number): string => new Date(ms).toISOString().slice(0, 10); // number-ok: ISO-8601 YYYY-MM-DD length

export async function isDailySpendCapReached(
  store: Store,
  costModel: SourceCostModel,
  limits: Limits,
  nowMs: number,
): Promise<boolean> {
  if (costModel.kind !== 'metered' || !costModel.daily_cap_limit_name) return false;
  const spent = await store.getDailySpending(costModel.bucket, utcDayString(nowMs));
  return spent.total_microusd >= limits[costModel.daily_cap_limit_name];
}

export function createConnectorContext(opts: CreateConnectorContextOptions): ConnectorContext {
  const nowMs = opts.nowMs ?? Date.now;
  const limits = Object.isFrozen(opts.limits) ? opts.limits : Object.freeze({ ...opts.limits });
  const scope = opts.readScope ?? createPrivateReadScope('connector-known');
  const convCache = new Map<string, string>();
  const folderCache = new Map<string, string>();
  const http = createConnectorHttp({
    accountId: opts.account.id,
    auth: opts.descriptor.auth,
    credentialStore: opts.credentialStore,
    limits,
    signal: opts.signal,
    nowMs,
  });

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
        convCache,
        folderCache,
        onEmit: opts.onEmit,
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
      await opts.store.recordSpending({
        ...entry,
        job: 'sync',
        day_utc: utcDayString(nowMs()),
      });
    },
    ...(opts.descriptor.auth.kind === 'custom_session'
      ? { sessionStore: createCustomSessionStore(opts.credentialStore, opts.account.id) }
      : {}),
  };
  return Object.freeze(ctx);
}
