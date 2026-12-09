// On-ask freshness checks and scheduled connector syncs (Plan 9, P14, R3, R34, Amendment 2).

import { createConnectorContext, isDailySpendCapReached } from '../connectors/context.ts';
import type { HelperSupervisor, HelperTable } from '../connectors/helpers.ts';
import { InvalidBatchError } from '../connectors/ingest.ts';
import type { ConnectorRegistryView } from '../connectors/registry.ts';
import type { SpendGuard } from '../connectors/spend.ts';
import type {
  Connector,
  ConnectorHttpOutcome,
  SourceDescriptor,
  SourcePartDescriptor,
} from '../contracts/connector.ts';
import type { CredentialStore } from '../contracts/credential-store.ts';
import type {
  FreshnessReport,
  FreshnessRequestOptions,
  SourceFreshnessEntry,
  SourceFreshnessErrorCode,
  SourceFreshnessOutcome,
} from '../contracts/queue.ts';
import type { Store } from '../contracts/store.ts';
import type { Limits } from '../limits.ts';
import type { Account, ItemFilter, ReadScope } from '../types.ts';

export interface SyncRunnerDeps {
  readonly store: Store;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly connectorsBySource: ReadonlyMap<string, Connector>;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly elevatedScope: ReadScope;
  readonly spendGuard: SpendGuard;
  readonly trackedWrite: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly trackSync: <T>(promise: Promise<T>) => Promise<T>;
  readonly isStopping: () => boolean;
  readonly nowMs: () => number;
  readonly onEmit: () => void;
  readonly onSyncStart: (accountId: string) => void;
  readonly onSyncEnd: (accountId: string, updated: Account | null, deferUntilMs?: number) => void;
  readonly signal: AbortSignal;
  readonly dataDir?: string;
  readonly helpers?: HelperTable;
  readonly helperSupervisor?: HelperSupervisor;
}

const findPart = (
  d: SourceDescriptor | undefined,
  partId: string,
): SourcePartDescriptor | undefined => d?.parts.find((p) => p.partId === partId) ?? d?.parts[0];

const makeEntry = (
  acct: Account,
  outcome: SourceFreshnessOutcome,
  checkedAt: number,
  itemsEmitted = 0,
  error?: SourceFreshnessErrorCode,
): SourceFreshnessEntry => ({
  source: acct.source,
  part: acct.part,
  account_id: acct.id,
  outcome,
  items_emitted: itemsEmitted,
  checked_at: checkedAt,
  ...(error ? { error } : {}),
});

export function nextUtcDayStartMs(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

function accountScheduledIntervalMs(
  descriptor: SourceDescriptor | undefined,
  partId: string,
  limits: Limits,
): number {
  const part = findPart(descriptor, partId);
  const limitName =
    part?.freshness.mode === 'interval'
      ? part.freshness.intervalLimit
      : part?.freshness.mode === 'on_ask'
        ? part.freshness.scheduledIntervalLimit
        : undefined;
  return limitName ? limits[limitName] : 0;
}

export function accountNextScheduledMs(
  account: Account,
  descriptor: SourceDescriptor | undefined,
  limits: Limits,
): number | null {
  if (account.status === 'paused' || account.status === 'auth_error') return null;
  const interval = accountScheduledIntervalMs(descriptor, account.part, limits);
  if (interval <= 0) return null;
  const due = (account.last_success_at ?? account.last_attempt_at ?? account.created_at) + interval;
  return account.next_attempt_at !== null && account.next_attempt_at > due
    ? account.next_attempt_at
    : due;
}

const mapErrorCode = (o: ConnectorHttpOutcome): SourceFreshnessErrorCode =>
  o === 'auth_expired' || o === 'rate_limited' || o === 'item_bad' ? o : 'transient';

async function recordSyncFailure(
  deps: SyncRunnerDeps,
  account: Account,
  code: SourceFreshnessErrorCode,
  itemsEmitted: number,
  retryAfterMs?: number | null,
): Promise<{ readonly entry: SourceFreshnessEntry; readonly updated: Account | null }> {
  const now = deps.nowMs();
  const failures = account.consecutive_failures + 1;
  const status =
    code === 'auth_expired'
      ? 'auth_error'
      : code === 'rate_limited'
        ? 'rate_limited'
        : failures >= deps.limits.ACCOUNT_STALE_MISSED_INTERVALS
          ? 'stale'
          : 'error';
  const updated = await deps
    .trackedWrite(() =>
      deps.store.updateAccountHealth(account.id, {
        status,
        last_attempt_at: now,
        next_attempt_at:
          code === 'auth_expired' ? null : now + (retryAfterMs ?? deps.limits.WORK_RETRY_BASE_MS),
        consecutive_failures: failures,
        last_error: code,
      }),
    )
    .catch(() => null);
  return { entry: makeEntry(account, 'failed', now, itemsEmitted, code), updated };
}

export function runAccountSync(
  deps: SyncRunnerDeps,
  account: Account,
  descriptor: SourceDescriptor,
  part: SourcePartDescriptor,
  connector: Connector,
): Promise<SourceFreshnessEntry> {
  if (deps.isStopping()) {
    return Promise.resolve(makeEntry(account, 'skipped', deps.nowMs()));
  }
  const task = (async (): Promise<SourceFreshnessEntry> => {
    deps.onSyncStart(account.id);
    let updated: Account | null = null;
    let deferUntilMs: number | undefined;
    try {
      if (
        await isDailySpendCapReached(
          deps.store,
          part.costModel,
          deps.limits,
          deps.nowMs(),
          deps.spendGuard,
        )
      ) {
        const now = deps.nowMs();
        const nextDay = nextUtcDayStartMs(now);
        const interval = accountScheduledIntervalMs(descriptor, account.part, deps.limits);
        deferUntilMs = interval > 0 ? Math.min(nextDay, now + interval) : nextDay;
        return makeEntry(account, 'cap_reached', now);
      }
      const ctx = createConnectorContext({
        store: deps.store,
        account,
        descriptor,
        part,
        credentialStore: deps.credentialStore,
        limits: deps.limits,
        signal: deps.signal,
        nowMs: deps.nowMs,
        readScope: deps.elevatedScope,
        spendGuard: deps.spendGuard,
        trackedWrite: deps.trackedWrite,
        onEmit: deps.onEmit,
        dataDir: deps.dataDir,
        helpers: deps.helpers,
        beforeHelperAction: async (accountId, _helper, action) => {
          if (action === 'unlink') await deps.helperSupervisor?.stopAccount(accountId);
        },
        onDetachedHelper: (child) => {
          deps.helperSupervisor?.trackDetached(child);
        },
      });
      await deps.helperSupervisor?.reconcileAccount(account, descriptor);
      const res = await connector.sync(ctx);
      const now = deps.nowMs();
      if (res.outcome === 'ok') {
        updated = await deps.trackedWrite(() =>
          deps.store.updateAccountHealth(account.id, {
            status: 'active',
            last_success_at: now,
            last_attempt_at: now,
            next_attempt_at: null,
            consecutive_failures: 0,
            last_error: null,
          }),
        );
        return makeEntry(account, 'synced', now, res.items_emitted);
      }
      const fail = await recordSyncFailure(
        deps,
        account,
        mapErrorCode(res.outcome),
        res.items_emitted,
        res.retry_after_ms,
      );
      updated = fail.updated;
      return fail.entry;
    } catch (err) {
      const code: SourceFreshnessErrorCode =
        err instanceof InvalidBatchError ? 'item_bad' : 'transient';
      const fail = await recordSyncFailure(deps, account, code, 0);
      updated = fail.updated;
      return fail.entry;
    } finally {
      deps.onSyncEnd(account.id, updated, deferUntilMs);
    }
  })();
  return deps.trackSync(task);
}

export async function runFreshnessRequest(
  deps: SyncRunnerDeps,
  filter?: ItemFilter,
  options?: FreshnessRequestOptions,
): Promise<FreshnessReport> {
  const filterSources =
    filter?.source === undefined
      ? null
      : Array.isArray(filter.source)
        ? filter.source
        : [filter.source];
  const targets = (await deps.store.listAccounts())
    .filter(
      (a) =>
        (!filter?.account_id || a.id === filter.account_id) &&
        (!filterSources || filterSources.includes(a.source)),
    )
    .map((account) => {
      const descriptor = deps.connectorRegistry.find(account.source);
      return { account, descriptor, part: findPart(descriptor, account.part) };
    })
    .filter(({ part }) => !part || part.freshness.mode === 'on_ask' || Boolean(options?.force));

  const sources = await Promise.all(
    targets.map(async ({ account, descriptor, part }): Promise<SourceFreshnessEntry> => {
      try {
        const now = deps.nowMs();
        if (deps.isStopping()) {
          return makeEntry(account, 'skipped', now);
        }
        await deps.helperSupervisor?.reconcileAccount(account, descriptor);
        if (
          !options?.force &&
          account.last_success_at !== null &&
          now - account.last_success_at < deps.limits.ON_ASK_FRESHNESS_MIN_AGE_MS
        ) {
          return makeEntry(account, 'fresh', now);
        }
        const connector = deps.connectorsBySource.get(account.source);
        if (!connector || !descriptor || !part) {
          return makeEntry(account, 'failed', now, 0, 'no_connector');
        }
        const syncPromise = runAccountSync(deps, account, descriptor, part, connector);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const wait = new Promise<'timed_out'>((resolve) => {
          const done = (): void => resolve('timed_out');
          options?.signal?.addEventListener('abort', done, { once: true });
          timer = setTimeout(() => {
            options?.signal?.removeEventListener('abort', done);
            done();
          }, deps.limits.ON_ASK_FRESHNESS_WAIT_MS);
        });
        const winner = await Promise.race([syncPromise, wait]);
        if (timer !== undefined) clearTimeout(timer);
        if (winner === 'timed_out') {
          void syncPromise.catch(() => undefined);
          return makeEntry(account, 'timed_out', deps.nowMs());
        }
        return winner;
      } catch {
        const fail = await recordSyncFailure(deps, account, 'transient', 0);
        return fail.entry;
      }
    }),
  );

  return {
    sources,
    all_fresh: sources.every(
      (s) => s.outcome === 'fresh' || s.outcome === 'synced' || s.outcome === 'skipped',
    ),
  };
}
