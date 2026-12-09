// ManageExecutor for source setup operations: connect_source, disconnect_source, sync_now
// (Lane L16, Amendments 11, 13, 21, 43, 44). Source-agnostic: dispatches solely on auth.kind.

import type {
  Account,
  CallerContext,
  Connector,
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
import type { SourceOperations, SourceOperationsDeps } from './types.ts';

const HANDLED_OPS = new Set<ManageSetupOp['op']>([
  'connect_source',
  'disconnect_source',
  'sync_now',
]);

function settledSetup(summary: string, signIn?: SignInStep): ManageExecution {
  return {
    status: 'settled',
    outcome: { status: 'done', action: 'setup', summary, ...(signIn ? { sign_in: signIn } : {}) },
  };
}

function summarizeFreshness(displayName: string, report: FreshnessReport): string {
  const entry = report.sources[0];
  if (!entry) return `Sync completed for ${displayName}.`;
  if (entry.outcome === 'cap_reached')
    return `Daily spend cap reached while syncing ${displayName}.`;
  if (entry.outcome === 'timed_out')
    return `Sync for ${displayName} is continuing in the background.`;
  if (entry.outcome === 'failed') {
    return entry.error === 'auth_expired'
      ? `Sign-in for ${displayName} expired. Reconnect it to sync again.`
      : `Sync for ${displayName} did not finish (${entry.error ?? 'error'}).`;
  }
  return `Sync completed for ${displayName}.`;
}

export function createSourceOperations(deps: SourceOperationsDeps): SourceOperations {
  const connectorsBySource = new Map<string, Connector>();
  for (const connector of deps.connectors) {
    connectorsBySource.set(connector.descriptor.sourceId, connector);
  }
  const getDescriptor = (sourceId: string): SourceDescriptor | undefined =>
    deps.connectorRegistry.find(sourceId) ?? connectorsBySource.get(sourceId)?.descriptor;

  const oauth = createOAuthCoordinator({
    store: deps.store,
    credentialStore: deps.credentialStore,
    limits: deps.limits,
    getDescriptor,
    dashboardBaseUrl: deps.dashboardBaseUrl,
    signInCallbackPath: deps.signInCallbackPath,
    nowMs: deps.nowMs,
  });
  const sessions = createSessionCoordinator({
    store: deps.store,
    credentialStore: deps.credentialStore,
    limits: deps.limits,
    dataDir: deps.dataDir,
    nowMs: deps.nowMs,
    localForAccount: deps.localForAccount,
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
      sessions.hasPending(descriptor.sourceId, existing?.id)
    ) {
      if (tap === 'check') return { status: 'no_tap_needed' };
      const connector = connectorsBySource.get(descriptor.sourceId);
      if (!connector) throw new EngineApiError('not_found', 'Connector is not registered.');
      const res = await sessions.complete(connector, existing);
      return settledSetup(res.summary, res.signIn);
    }

    if (tap !== 'given') {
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

    if (descriptor.auth.kind === 'oauth2') {
      const step = await oauth.begin(descriptor, descriptor.auth, existing?.id);
      const summary =
        step.kind === 'owner_step'
          ? `Register app credentials for ${descriptor.displayName} at the terminal before connecting.`
          : `Open the sign-in address on this machine to connect ${descriptor.displayName}.`;
      return settledSetup(summary, step);
    }
    if (descriptor.auth.kind === 'custom_session') {
      const connector = connectorsBySource.get(descriptor.sourceId);
      if (!connector) throw new EngineApiError('not_found', 'Connector is not registered.');
      const res = await sessions.begin(connector, existing);
      return settledSetup(res.summary, res.signIn);
    }
    throw new EngineApiError('bad_request', 'This source does not use interactive sign-in.');
  }

  async function handleDisconnect(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    const account = await resolveDisconnectTarget(op);
    oauth.cancelForAccount(account.id);
    sessions.cancelForAccount(account.id);

    const descriptor = getDescriptor(account.source);
    const connector = connectorsBySource.get(account.source);
    if (descriptor?.auth.kind === 'oauth2') {
      await oauth.revoke(descriptor, descriptor.auth, account.id);
    } else if (descriptor?.auth.kind === 'custom_session' && connector) {
      await sessions.revoke(connector, account.id);
    }

    const keys = await deps.credentialStore.listKeys(account.id);
    const owned = keys.filter((k) => k === account.id || k.startsWith(`${account.id}.`));
    await Promise.all(owned.map((k) => deps.credentialStore.delete(k)));
    await deps.store.updateAccountHealth(account.id, { status: 'paused', next_attempt_at: null });
    return settledSetup(`Disconnected ${account.display_name}. Held items remain searchable.`);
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
    activeSyncIds.add(account.id);
    try {
      const report = await deps.queue.requestFreshness(
        { account_id: account.id, source: account.source },
        { force: true },
      );
      return settledSetup(summarizeFreshness(account.display_name, report));
    } finally {
      activeSyncIds.delete(account.id);
    }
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
    for (const acct of toSync) activeSyncIds.add(acct.id);
    try {
      await Promise.all(
        toSync.map((a) =>
          deps.queue.requestFreshness({ account_id: a.id, source: a.source }, { force: true }),
        ),
      );
    } finally {
      for (const acct of toSync) activeSyncIds.delete(acct.id);
    }
    return settledSetup(`Sync completed for ${toSync.length} accounts.`);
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
      completeCallback: (input) => oauth.completeCallback(input),
      storeSecret: (request) => oauth.storeSecret(request),
    },
  };
}
