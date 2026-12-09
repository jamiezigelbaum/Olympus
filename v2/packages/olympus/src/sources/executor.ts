// ManageExecutor for source setup operations: connect_source, disconnect_source, sync_now
// (Lane L16, Amendments 11, 13, 21, 43, 44, 46). Source-agnostic: dispatches solely on auth.kind.

import type {
  Account,
  CallerContext,
  FreshnessReport,
  SourceDescriptor,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type ManageExecution,
  type ManageExecutor,
  type TapProof,
} from '../contracts.ts';
import type { ManageOperation, ManageSetupOp, SignInStep } from '../engine/api-types.ts';
import { createOAuthCoordinator } from './oauth.ts';
import { createSessionCoordinator } from './session.ts';
import type { AccountLock, SourceOperations, SourceOperationsDeps } from './types.ts';

const HANDLED_OPS = new Set<ManageSetupOp['op']>([
  'connect_source',
  'disconnect_source',
  'sync_now',
]);

type SyncAccountOutcome = 'done' | 'timed_out' | 'failed';

interface SyncAccountEntry {
  readonly account_id: string;
  readonly source: string;
  readonly outcome: SyncAccountOutcome;
  readonly reason?: string;
}

function settledSetup(
  summary: string,
  options?: { readonly signIn?: SignInStep; readonly detail?: Readonly<Record<string, unknown>> },
): ManageExecution {
  return {
    status: 'settled',
    outcome: {
      status: 'done',
      action: 'setup',
      summary,
      ...(options?.signIn ? { sign_in: options.signIn } : {}),
      ...(options?.detail ? { detail: options.detail } : {}),
    },
  };
}

function createAccountLock(): AccountLock {
  const tails = new Map<string, Promise<void>>();
  return async <T>(accountId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = tails.get(accountId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    tails.set(accountId, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(accountId) === tail) tails.delete(accountId);
    }
  };
}

function classifyFreshness(account: Account, report: FreshnessReport): SyncAccountEntry {
  const entry = report.sources.find((s) => s.account_id === account.id) ?? report.sources[0];
  if (!entry) {
    return {
      account_id: account.id,
      source: account.source,
      outcome: report.all_fresh ? 'done' : 'failed',
    };
  }
  if (entry.outcome === 'fresh' || entry.outcome === 'synced') {
    return { account_id: account.id, source: account.source, outcome: 'done' };
  }
  if (entry.outcome === 'timed_out') {
    return { account_id: account.id, source: account.source, outcome: 'timed_out' };
  }
  return {
    account_id: account.id,
    source: account.source,
    outcome: 'failed',
    reason: entry.error ?? entry.outcome,
  };
}

function summarizeSingleSync(account: Account, entry: SyncAccountEntry): string {
  if (entry.outcome === 'done') return `Sync completed for ${account.display_name}.`;
  if (entry.outcome === 'timed_out') {
    return `Sync for ${account.display_name} is continuing in the background.`;
  }
  if (entry.reason === 'cap_reached') {
    return `Daily spend cap reached while syncing ${account.display_name}.`;
  }
  if (entry.reason === 'auth_expired') {
    return `Sign-in for ${account.display_name} expired. Reconnect it to sync again.`;
  }
  return `Sync for ${account.display_name} did not finish (${entry.reason ?? 'error'}).`;
}

function summarizeMultiSync(entries: readonly SyncAccountEntry[]): string {
  let done = 0;
  let timedOut = 0;
  let failed = 0;
  for (const entry of entries) {
    if (entry.outcome === 'done') done += 1;
    else if (entry.outcome === 'timed_out') timedOut += 1;
    else failed += 1;
  }
  if (timedOut === 0 && failed === 0) return `Sync completed for ${done} accounts.`;
  const parts: string[] = [];
  if (done > 0) parts.push(`${done} done`);
  if (timedOut > 0) parts.push(`${timedOut} timed out`);
  if (failed > 0) parts.push(`${failed} failed`);
  return `Sync results for ${entries.length} accounts: ${parts.join(', ')}.`;
}

function needsTapForConnect(descriptor: SourceDescriptor, existing?: Account): ManageExecution {
  return {
    status: 'needs_tap',
    kind: 'connect_source',
    summary: `Connect ${descriptor.displayName}`,
    metadata: {
      op: 'connect_source',
      source: descriptor.sourceId,
      ...(existing ? { account_id: existing.id } : {}),
    },
  };
}

export function createSourceOperations(deps: SourceOperationsDeps): SourceOperations {
  const descriptorsBySource = new Map<string, SourceDescriptor>();
  for (const connector of deps.connectors ?? []) {
    descriptorsBySource.set(connector.descriptor.sourceId, connector.descriptor);
  }
  const getDescriptor = (sourceId: string): SourceDescriptor | undefined =>
    deps.connectorRegistry.find(sourceId) ?? descriptorsBySource.get(sourceId);

  const withAccountLock = createAccountLock();
  const oauth = createOAuthCoordinator({
    store: deps.store,
    credentialStore: deps.credentialStore,
    limits: deps.limits,
    getDescriptor,
    dashboardBaseUrl: deps.dashboardBaseUrl,
    host: deps.host,
    port: deps.port,
    signInCallbackPath: deps.signInCallbackPath,
    signInOpenPath: deps.signInOpenPath,
    nowMs: deps.nowMs,
    withAccountLock,
  });
  const sessions = createSessionCoordinator({
    store: deps.store,
    queue: deps.queue,
    limits: deps.limits,
    nowMs: deps.nowMs,
    withAccountLock,
  });
  const activeSyncIds = new Set<string>();

  async function requireAccount(accountId: string, expectedSource?: string): Promise<Account> {
    const account = await deps.store.getAccount(accountId);
    if (!account) throw new EngineApiError('not_found', 'Account not found.');
    if (expectedSource && account.source !== expectedSource) {
      throw new EngineApiError('bad_request', 'Account does not belong to the specified source.');
    }
    return account;
  }

  async function resolveDisconnectTarget(op: ManageSetupOp): Promise<Account> {
    if (op.account_id) return requireAccount(op.account_id, op.source);
    if (!op.source) {
      throw new EngineApiError('bad_request', 'disconnect_source requires account_id or source.');
    }
    if (!getDescriptor(op.source)) throw new EngineApiError('not_found', 'Unknown source.');
    const accounts = await deps.store.listAccounts({ source: op.source });
    if (accounts.length === 0) throw new EngineApiError('not_found', 'No connected account found.');
    if (accounts.length > 1) {
      throw new EngineApiError(
        'bad_request',
        'Multiple accounts exist for this source; specify account_id.',
      );
    }
    return accounts[0]!;
  }

  async function handleConnect(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    const sourceId = typeof op.source === 'string' ? op.source.trim() : '';
    if (!sourceId) throw new EngineApiError('bad_request', 'connect_source requires a source.');
    const descriptor = getDescriptor(sourceId);
    if (!descriptor) throw new EngineApiError('not_found', 'Unknown source.');
    const existing = op.account_id
      ? await requireAccount(op.account_id, descriptor.sourceId)
      : undefined;

    if (
      descriptor.auth.kind === 'custom_session' &&
      existing &&
      sessions.hasPending(descriptor.sourceId, existing.id)
    ) {
      if (tap === 'check') return { status: 'no_tap_needed' };
      const res = await sessions.complete(descriptor, existing);
      if (res) return settledSetup(res.summary, { signIn: res.signIn });
      if (tap !== 'given') return needsTapForConnect(descriptor, existing);
    }

    if (tap !== 'given') return needsTapForConnect(descriptor, existing);

    if (descriptor.auth.kind === 'oauth2') {
      const step = await oauth.begin(descriptor, descriptor.auth, existing);
      const summary =
        step.kind === 'owner_step'
          ? `Register app credentials for ${descriptor.displayName} at the terminal before connecting.`
          : `Open the sign-in address on this machine to connect ${descriptor.displayName}.`;
      return settledSetup(summary, { signIn: step });
    }
    if (descriptor.auth.kind === 'custom_session') {
      const res = await sessions.begin(descriptor, existing);
      return settledSetup(res.summary, { signIn: res.signIn });
    }
    throw new EngineApiError('bad_request', 'This source does not use interactive sign-in.');
  }

  async function handleDisconnect(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    const account = await resolveDisconnectTarget(op);
    return withAccountLock(account.id, async () => {
      oauth.cancelForAccount(account.id);
      sessions.cancelForAccount(account.id);

      const descriptor = getDescriptor(account.source);
      if (descriptor?.auth.kind === 'oauth2') {
        await oauth.revoke(descriptor, descriptor.auth, account.id);
      } else if (descriptor?.auth.kind === 'custom_session') {
        const unlinked = await sessions.revoke(account.id);
        if (!unlinked.ok) {
          return settledSetup(
            `Could not disconnect ${descriptor.displayName}: not unlinked (${unlinked.reason}).`,
          );
        }
      }

      const keys = await deps.credentialStore.listKeys(account.id);
      const owned = keys.filter((k) => k === account.id || k.startsWith(`${account.id}.`));
      await Promise.all(owned.map((k) => deps.credentialStore.delete(k)));
      await deps.store.updateAccountHealth(account.id, { status: 'paused', next_attempt_at: null });

      if (descriptor?.auth.kind === 'custom_session') {
        return settledSetup(
          `Disconnected ${descriptor.displayName} here, held items stay searchable, and if the app still lists this device, remove it there.`,
        );
      }
      return settledSetup(`Disconnected ${account.display_name}. Held items remain searchable.`);
    });
  }

  async function runOneSync(account: Account): Promise<SyncAccountEntry> {
    activeSyncIds.add(account.id);
    try {
      const report = await deps.queue.requestFreshness(
        { account_id: account.id, source: account.source },
        { force: true },
      );
      return classifyFreshness(account, report);
    } catch {
      return {
        account_id: account.id,
        source: account.source,
        outcome: 'failed',
        reason: 'transient',
      };
    } finally {
      activeSyncIds.delete(account.id);
    }
  }

  async function syncAccount(account: Account): Promise<ManageExecution> {
    if (account.status === 'paused') {
      return settledSetup(`${account.display_name} is disconnected. Reconnect it to sync again.`);
    }
    if (account.status === 'auth_error' || account.status === 'needs_owner') {
      return settledSetup(
        `Sign-in for ${account.display_name} has expired. Reconnect it to sync again.`,
      );
    }
    if (activeSyncIds.has(account.id)) {
      return settledSetup(`${account.display_name} is already syncing.`);
    }
    const entry = await runOneSync(account);
    return settledSetup(summarizeSingleSync(account, entry), { detail: { accounts: [entry] } });
  }

  async function handleSyncNow(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    if (op.account_id) return syncAccount(await requireAccount(op.account_id, op.source));
    if (op.source && !getDescriptor(op.source)) {
      throw new EngineApiError('not_found', 'Unknown source.');
    }
    const accounts = await deps.store.listAccounts(op.source ? { source: op.source } : undefined);
    if (accounts.length === 0) return settledSetup('No connected accounts to sync.');
    if (accounts.length === 1) return syncAccount(accounts[0]!);

    const eligible = accounts.filter(
      (a) => a.status !== 'paused' && a.status !== 'auth_error' && a.status !== 'needs_owner',
    );
    if (eligible.length === 0) {
      return settledSetup(
        'Matching accounts are disconnected or expired. Reconnect to sync again.',
      );
    }
    const toSync = eligible.filter((a) => !activeSyncIds.has(a.id));
    if (toSync.length === 0) return settledSetup('Sync is already in progress.');

    const entries = await Promise.all(toSync.map((account) => runOneSync(account)));
    return settledSetup(summarizeMultiSync(entries), { detail: { accounts: entries } });
  }

  const executor: ManageExecutor = {
    handles: (op: ManageOperation) => op.action === 'setup' && HANDLED_OPS.has(op.op),
    async execute(op: ManageOperation, caller: CallerContext, tap: TapProof) {
      if (op.action !== 'setup' || !HANDLED_OPS.has(op.op)) {
        throw new EngineApiError('bad_request', 'Unsupported source operation.');
      }
      if (!caller.sender_is_owner) {
        throw new EngineApiError('forbidden', 'Only the owner may manage sources.');
      }
      if (op.op === 'connect_source') return handleConnect(op, tap);
      if (op.op === 'disconnect_source') return handleDisconnect(op, tap);
      return handleSyncNow(op, tap);
    },
  };

  return {
    executor,
    signInDoor: {
      openSignIn: (input) => oauth.openSignIn(input),
      completeCallback: (input) => oauth.completeCallback(input),
      storeSecret: (request) => oauth.storeSecret(request),
    },
  };
}
