// On-ask freshness checks and scheduled connector syncs (Plan 9, P14, R3, R34, Amendment 2).

import { createConnectorContext, isDailySpendCapReached } from '../connectors/context.ts';
import type { HelperSupervisor, HelperTable } from '../connectors/helpers.ts';
import { InvalidBatchError } from '../connectors/ingest.ts';
import type { ConnectorRegistryView } from '../connectors/registry.ts';
import type { SpendGuard } from '../connectors/spend.ts';
import type {
  Connector,
  ConnectorContext,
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
import {
  ACCOUNT_ERROR_CODES,
  type Account,
  type AccountErrorCode,
  type ItemFilter,
  type ReadScope,
} from '../types.ts';

export interface SyncRunnerDeps {
  readonly store: Store;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly connectorsBySource: ReadonlyMap<string, Connector>;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly elevatedScope: ReadScope;
  readonly spendGuard: SpendGuard;
  readonly admit: <T>(fn: (signal: AbortSignal) => Promise<T>) => Promise<T> | null;
  readonly withAccountHold: <T>(accountId: string, fn: () => Promise<T>) => Promise<T>;
  readonly nowMs: () => number;
  readonly onEmit: () => void;
  readonly onSyncStart: (accountId: string) => void;
  readonly onSyncEnd: (accountId: string, updated: Account | null, deferUntilMs?: number) => void;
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
  const last = account.last_success_at ?? account.last_attempt_at;
  const due = last !== null ? last + interval : account.created_at;
  return account.next_attempt_at !== null && account.next_attempt_at > due
    ? account.next_attempt_at
    : due;
}

function toAccountErrorCode(raw: string | undefined): AccountErrorCode {
  return raw !== undefined && Object.hasOwn(ACCOUNT_ERROR_CODES, raw)
    ? (raw as AccountErrorCode)
    : 'transient';
}

interface UnitScope {
  readonly signal: AbortSignal;
  readonly enter: <T>(fn: () => T) => T;
  readonly close: () => Promise<void>;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { readonly then?: unknown }).then === 'function'
  );
}

function createUnitScope(parentSignal: AbortSignal): UnitScope {
  const controller = new AbortController();
  let open = true;
  let active = 0;
  let drainResolve: (() => void) | null = null;
  const onParentAbort = (): void => {
    controller.abort(parentSignal.reason);
  };
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const finishCall = (): void => {
    active -= 1;
    if (!open && active === 0 && drainResolve) {
      const resolve = drainResolve;
      drainResolve = null;
      resolve();
    }
  };
  return {
    signal: controller.signal,
    enter<T>(fn: () => T): T {
      if (!open) throw new Error('Connector context is closed');
      active += 1;
      let result: T;
      try {
        result = fn();
      } catch (err) {
        finishCall();
        throw err;
      }
      if (isPromiseLike(result)) {
        void Promise.resolve(result).then(finishCall, finishCall);
      } else {
        finishCall();
      }
      return result;
    },
    async close(): Promise<void> {
      open = false;
      if (active > 0) {
        await new Promise<void>((resolve) => {
          drainResolve = resolve;
        });
      }
      parentSignal.removeEventListener('abort', onParentAbort);
      if (!controller.signal.aborted) controller.abort();
    },
  };
}

function hasFunctionOwnKey(value: object): boolean {
  return Reflect.ownKeys(value).some((key) => typeof Reflect.get(value, key) === 'function');
}

function bindDoors<T extends object>(handle: T, scope: UnitScope): T {
  const bound: Record<PropertyKey, unknown> = {};
  for (const key of Reflect.ownKeys(handle)) {
    const value: unknown = Reflect.get(handle, key);
    if (typeof value === 'function') {
      const fn = value as (...args: readonly unknown[]) => unknown;
      bound[key] = (...args: readonly unknown[]): unknown => {
        if (key === 'nowMs') return scope.enter(() => Reflect.apply(fn, handle, args));
        try {
          return scope.enter(() => Reflect.apply(fn, handle, args));
        } catch (err) {
          return Promise.reject(err);
        }
      };
    } else if (
      value !== null &&
      typeof value === 'object' &&
      !(value instanceof AbortSignal) &&
      hasFunctionOwnKey(value)
    ) {
      bound[key] = bindDoors(value, scope);
    } else {
      bound[key] = value;
    }
  }
  return Object.freeze(bound) as T;
}

async function withAccountContext<T>(
  deps: SyncRunnerDeps,
  account: Account,
  descriptor: SourceDescriptor,
  part: SourcePartDescriptor,
  parentSignal: AbortSignal,
  fn: (ctx: ConnectorContext) => Promise<T>,
  pending = false,
): Promise<T> {
  const scope = createUnitScope(parentSignal);
  const raw = createConnectorContext({
    store: deps.store,
    account,
    descriptor,
    part,
    pending,
    credentialStore: deps.credentialStore,
    limits: deps.limits,
    signal: scope.signal,
    nowMs: deps.nowMs,
    readScope: deps.elevatedScope,
    spendGuard: deps.spendGuard,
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
  const ctx = bindDoors(raw, scope);
  try {
    return await fn(ctx);
  } finally {
    await scope.close();
  }
}

export async function runWithConnector<T>(
  deps: SyncRunnerDeps,
  accountId: string,
  fn: (connector: Connector, ctx: ConnectorContext) => Promise<T>,
): Promise<T> {
  const admitted = deps.admit(async (signal) => {
    const account = await deps.store.getAccount(accountId);
    if (!account) throw new Error(`Account not found: ${accountId}`);
    const descriptor = deps.connectorRegistry.find(account.source);
    const part = findPart(descriptor, account.part);
    const connector = deps.connectorsBySource.get(account.source);
    if (!connector || !descriptor || !part) {
      throw new Error(`No connector registered for source: ${account.source}`);
    }
    return deps.withAccountHold(account.id, async () => {
      if (signal.aborted) throw new Error('Queue is stopping or stopped');
      const latest = (await deps.store.getAccount(account.id)) ?? account;
      if (signal.aborted) throw new Error('Queue is stopping or stopped');
      return withAccountContext(deps, latest, descriptor, part, signal, (ctx) =>
        fn(connector, ctx),
      );
    });
  });
  if (!admitted) throw new Error('Queue is stopping or stopped');
  return admitted;
}

export async function runWithPendingConnector<T>(
  deps: SyncRunnerDeps,
  source: string,
  partId: string,
  pendingAccountId: string,
  fn: (connector: Connector, ctx: ConnectorContext) => Promise<T>,
): Promise<T> {
  const admitted = deps.admit(async (signal) => {
    if (await deps.store.getAccount(pendingAccountId)) {
      throw new Error(`Account already exists: ${pendingAccountId}`);
    }
    if (!pendingAccountId || pendingAccountId.trim() === '') {
      throw new Error('Pending account id is required');
    }
    const descriptor = deps.connectorRegistry.find(source);
    const part = descriptor?.parts.find((p) => p.partId === partId);
    const connector = deps.connectorsBySource.get(source);
    if (!connector || !descriptor || !part) {
      throw new Error(`No connector registered for source: ${source}`);
    }
    if (descriptor.auth.kind !== 'custom_session') {
      throw new Error(`Pending connector requires custom_session auth: ${source}`);
    }
    return deps.withAccountHold(pendingAccountId, async () => {
      if (signal.aborted) throw new Error('Queue is stopping or stopped');
      if (await deps.store.getAccount(pendingAccountId)) {
        throw new Error(`Account already exists: ${pendingAccountId}`);
      }
      if (signal.aborted) throw new Error('Queue is stopping or stopped');
      const now = deps.nowMs();
      const account: Account = {
        id: pendingAccountId,
        source,
        part: part.partId,
        external_account_id: '',
        display_name: '',
        status: 'paused',
        cursor_json: '{}',
        config_json: '{}',
        last_success_at: null,
        last_attempt_at: null,
        next_attempt_at: null,
        consecutive_failures: 0,
        last_error: null,
        created_at: now,
        updated_at: now,
      };
      return withAccountContext(
        deps,
        account,
        descriptor,
        part,
        signal,
        (ctx) => fn(connector, ctx),
        true,
      );
    });
  });
  if (!admitted) throw new Error('Queue is stopping or stopped');
  return admitted;
}

async function recordSyncFailure(
  deps: SyncRunnerDeps,
  account: Account,
  rawCode: string | undefined,
  itemsEmitted: number,
  retryAfterMs?: number | null,
): Promise<{ readonly entry: SourceFreshnessEntry; readonly updated: Account | null }> {
  const code = toAccountErrorCode(rawCode);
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
  const updated = await deps.store
    .updateAccountHealth(account.id, {
      status,
      last_attempt_at: now,
      next_attempt_at:
        code === 'auth_expired' ? null : now + (retryAfterMs ?? deps.limits.WORK_RETRY_BASE_MS),
      consecutive_failures: failures,
      last_error: code,
    })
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
  const admitted = deps.admit(async (signal): Promise<SourceFreshnessEntry> => {
    deps.onSyncStart(account.id);
    let updated: Account | null = null;
    let deferUntilMs: number | undefined;
    try {
      const checkCap = async (): Promise<SourceFreshnessEntry | null> => {
        if (
          !(await isDailySpendCapReached(
            deps.store,
            part.costModel,
            deps.limits,
            deps.nowMs(),
            deps.spendGuard,
          ))
        ) {
          return null;
        }
        const now = deps.nowMs();
        const nextDay = nextUtcDayStartMs(now);
        const interval = accountScheduledIntervalMs(descriptor, account.part, deps.limits);
        deferUntilMs = interval > 0 ? Math.min(nextDay, now + interval) : nextDay;
        return makeEntry(account, 'cap_reached', now);
      };
      const earlyCap = await checkCap();
      if (earlyCap) return earlyCap;
      if (signal.aborted) return makeEntry(account, 'skipped', deps.nowMs());
      return await deps.withAccountHold(account.id, async () => {
        if (signal.aborted) {
          return makeEntry(account, 'skipped', deps.nowMs());
        }
        const heldCap = await checkCap();
        if (heldCap) return heldCap;
        const current = (await deps.store.getAccount(account.id)) ?? account;
        if (signal.aborted) {
          return makeEntry(current, 'skipped', deps.nowMs());
        }
        await deps.helperSupervisor?.reconcileAccount(current, descriptor);
        if (signal.aborted) {
          return makeEntry(current, 'skipped', deps.nowMs());
        }
        const res = await withAccountContext(deps, current, descriptor, part, signal, (ctx) =>
          connector.sync(ctx),
        );
        const now = deps.nowMs();
        if (res.outcome === 'ok') {
          updated = await deps.store.updateAccountHealth(current.id, {
            status: 'active',
            last_success_at: now,
            last_attempt_at: now,
            next_attempt_at: null,
            consecutive_failures: 0,
            last_error: null,
          });
          return makeEntry(current, 'synced', now, res.items_emitted);
        }
        const fail = await recordSyncFailure(
          deps,
          current,
          res.outcome,
          res.items_emitted,
          res.retry_after_ms,
        );
        updated = fail.updated;
        return fail.entry;
      });
    } catch (err) {
      const code: SourceFreshnessErrorCode =
        err instanceof InvalidBatchError ? 'item_bad' : 'transient';
      const fail = await recordSyncFailure(deps, account, code, 0);
      updated = fail.updated;
      return fail.entry;
    } finally {
      deps.onSyncEnd(account.id, updated, deferUntilMs);
    }
  });
  return admitted ?? Promise.resolve(makeEntry(account, 'skipped', deps.nowMs()));
}

export async function runFreshnessRequest(
  deps: SyncRunnerDeps,
  filter?: ItemFilter,
  options?: FreshnessRequestOptions,
): Promise<FreshnessReport> {
  const admitted = deps.admit(async (signal): Promise<FreshnessReport> => {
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
          if (signal.aborted) {
            return makeEntry(account, 'skipped', now);
          }
          await deps.helperSupervisor?.reconcileAccount(account, descriptor);
          if (signal.aborted) {
            return makeEntry(account, 'skipped', deps.nowMs());
          }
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
          let onOptAbort: (() => void) | undefined;
          const wait = new Promise<'timed_out'>((resolve) => {
            const done = (): void => resolve('timed_out');
            onOptAbort = done;
            options?.signal?.addEventListener('abort', done, { once: true });
            timer = setTimeout(() => {
              options?.signal?.removeEventListener('abort', done);
              done();
            }, deps.limits.ON_ASK_FRESHNESS_WAIT_MS);
          });
          const winner = await Promise.race([syncPromise, wait]);
          if (timer !== undefined) clearTimeout(timer);
          if (onOptAbort) options?.signal?.removeEventListener('abort', onOptAbort);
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
  });
  return admitted ?? { sources: [], all_fresh: true };
}
