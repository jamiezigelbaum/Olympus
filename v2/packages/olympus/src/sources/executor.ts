// ManageExecutor for source setup operations: connect_source, disconnect_source, sync_now
// (Lane L16, Amendments 11, 13, 21, 43, 44, 46, 51, 57). Source-agnostic: dispatches solely on auth.kind.

import { randomUUID } from 'node:crypto';
import type {
  Account,
  CallerContext,
  Connector,
  ConnectorRegistryView,
  CredentialStore,
  FreshnessReport,
  Limits,
  Queue,
  ReadScope,
  SourceDescriptor,
  Store,
} from '@olympus/memory-core';
import { resolveCredentialAccountId } from '@olympus/memory-core/connectors/oauth';
import {
  EngineApiError,
  type ManageExecution,
  type ManageExecutor,
  type SignInDoor,
  type TapProof,
} from '../contracts.ts';
import type {
  ManageOperation,
  ManageSetupOp,
  SignInSecretRequest,
  SignInStep,
} from '../engine/api-types.ts';
import { createOAuthCoordinator } from './oauth.ts';
import { createSessionCoordinator } from './session.ts';
import { createSignInLifecycle, toTypedError } from './sign-in.ts';

export interface SourceOperationsDeps {
  readonly store: Store;
  readonly readScope?: ReadScope;
  readonly credentialStore: CredentialStore;
  readonly queue: Pick<Queue, 'requestFreshness' | 'withConnector' | 'withPendingConnector'> &
    Partial<Pick<Queue, 'reconcileIngestion' | 'refreshSchedule'>>;
  readonly limits: Limits;
  readonly connectorRegistry: ConnectorRegistryView;
  readonly dashboardBaseUrl: string;
  readonly host?: string;
  readonly port?: number;
  readonly signInCallbackPath: string;
  readonly signInOpenPath: string;
  readonly nowMs: () => number;
  readonly connectors?: readonly Connector[];
  readonly issueIngestToken?: (
    sourceId: string,
    label: string,
  ) => Promise<{ readonly token: string; readonly tokenId: string }>;
}

export interface SourceOperations {
  readonly executor: ManageExecutor;
  readonly signInDoor: SignInDoor;
}

const HANDLED_OPS = new Set<ManageSetupOp['op']>([
  'connect_source',
  'disconnect_source',
  'rename_source',
  'set_folder_sync_mode',
  'list_folder_tree',
  'prune_filtered',
  'sync_now',
]);

type SyncOutcome = 'done' | 'timed_out' | 'already_syncing' | 'not_connected' | 'failed';
interface SyncEntry {
  readonly account_id: string;
  readonly source: string;
  readonly outcome: SyncOutcome;
  readonly reason?: string;
}

const SYNC_LABELS: readonly [SyncOutcome, string][] = [
  ['done', 'done'],
  ['timed_out', 'timed out'],
  ['already_syncing', 'already syncing'],
  ['not_connected', 'not connected'],
  ['failed', 'failed'],
];

const settledSetup = (
  summary: string,
  options?: { readonly signIn?: SignInStep; readonly detail?: Readonly<Record<string, unknown>> },
): ManageExecution => ({
  status: 'settled',
  outcome: {
    status: 'done',
    action: 'setup',
    summary,
    ...(options?.signIn ? { sign_in: options.signIn } : {}),
    ...(options?.detail ? { detail: options.detail } : {}),
  },
});

const needsTapForConnect = (descriptor: SourceDescriptor, accountId?: string): ManageExecution => ({
  status: 'needs_tap',
  kind: 'connect_source',
  summary: `Connect ${descriptor.displayName}`,
  metadata: {
    op: 'connect_source',
    source: descriptor.sourceId,
    ...(accountId ? { account_id: accountId } : {}),
  },
});

function classifyFreshness(account: Account, report: FreshnessReport): SyncEntry {
  const base = { account_id: account.id, source: account.source };
  const entry = report.sources.find((s) => s.account_id === account.id) ?? report.sources[0];
  if (!entry) return { ...base, outcome: report.all_fresh ? 'done' : 'failed' };
  if (entry.outcome === 'fresh' || entry.outcome === 'synced') return { ...base, outcome: 'done' };
  if (entry.outcome === 'timed_out') return { ...base, outcome: 'timed_out' };
  return { ...base, outcome: 'failed', reason: entry.error ?? entry.outcome };
}

function summarizeSingleSync(account: Account, entry: SyncEntry): string {
  const name = account.display_name;
  if (entry.outcome === 'done') return `Sync completed for ${name}.`;
  if (entry.outcome === 'timed_out') return `Sync for ${name} is continuing in the background.`;
  if (entry.outcome === 'already_syncing') return `${name} is already syncing.`;
  if (entry.outcome === 'not_connected') {
    return entry.reason === 'disconnected'
      ? `${name} is disconnected. Reconnect it to sync again.`
      : `Sign-in for ${name} has expired. Reconnect it to sync again.`;
  }
  if (entry.reason === 'cap_reached') return `Daily spend cap reached while syncing ${name}.`;
  if (entry.reason === 'auth_expired')
    return `Sign-in for ${name} expired. Reconnect it to sync again.`;
  return `Sync for ${name} did not finish (${entry.reason ?? 'error'}).`;
}

function summarizeMultiSync(entries: readonly SyncEntry[]): string {
  const counts: Record<SyncOutcome, number> = {
    done: 0,
    timed_out: 0,
    already_syncing: 0,
    not_connected: 0,
    failed: 0,
  };
  for (const e of entries) counts[e.outcome] += 1;
  if (counts.done === entries.length) return `Sync completed for ${counts.done} accounts.`;
  if (counts.not_connected === entries.length) {
    return 'Matching accounts are disconnected or expired. Reconnect to sync again.';
  }
  if (counts.already_syncing === entries.length) return 'Sync is already in progress.';
  const parts = SYNC_LABELS.filter(([k]) => counts[k] > 0).map(([k, l]) => `${counts[k]} ${l}`);
  return `Sync results for ${entries.length} accounts: ${parts.join(', ')}.`;
}

export function createSourceOperations(deps: SourceOperationsDeps): SourceOperations {
  const bySource = new Map(
    (deps.connectors ?? []).map((c) => [c.descriptor.sourceId, c.descriptor]),
  );
  const getDescriptor = (sourceId: string): SourceDescriptor | undefined =>
    deps.connectorRegistry.find(sourceId) ?? bySource.get(sourceId);

  const lifecycle = createSignInLifecycle({ limits: deps.limits, nowMs: deps.nowMs });
  const oauth = createOAuthCoordinator({ ...deps, getDescriptor, lifecycle });
  const sessions = createSessionCoordinator({ ...deps, lifecycle });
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
      const roots = new Set(accounts.map((a) => resolveCredentialAccountId(a)));
      if (roots.size === 1) {
        const [rootId] = roots;
        const primary = accounts.find((a) => a.id === rootId);
        if (primary) return primary;
      }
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

    if (descriptor.auth.kind === 'custom_session') {
      const pending = lifecycle.findLive(
        (r) =>
          r.sourceId === descriptor.sourceId &&
          r.payload?.kind === 'custom_session' &&
          (op.account_id ? r.payload.accountId === op.account_id : !r.existingAccountId),
      );
      if (pending) {
        if (tap === 'check') return { status: 'no_tap_needed' };
        const res = await sessions.finish(descriptor, pending);
        return res
          ? settledSetup(res.summary, { signIn: res.signIn })
          : needsTapForConnect(descriptor, pending.existingAccountId);
      }
    }

    if (tap !== 'given') {
      const existing = op.account_id
        ? await requireAccount(op.account_id, descriptor.sourceId)
        : undefined;
      return needsTapForConnect(descriptor, existing?.id);
    }

    if (descriptor.auth.kind === 'none') {
      const firstPart = descriptor.parts[0];
      const partId = firstPart?.partId ?? 'default';
      const account = await deps.store.upsertAccount({
        source: descriptor.sourceId,
        part: partId,
        external_account_id: 'default',
        display_name: descriptor.displayName,
        status: 'active',
      });
      const isPush = firstPart?.freshness.mode === 'push';
      if (descriptor.local) {
        void deps.queue
          .requestFreshness(
            { account_id: account.id, source: descriptor.sourceId },
            { force: true },
          )
          .catch(() => {});
      }
      if (isPush && deps.issueIngestToken) {
        const issued = await deps.issueIngestToken(
          descriptor.sourceId,
          `${descriptor.displayName} push (${new Date(deps.nowMs()).toISOString().slice(0, 10)})`,
        );
        return settledSetup(
          `Connected ${descriptor.displayName}. If running on this Mac, local sync has started. To push from another Mac, run the command below.`,
          {
            detail: {
              account_id: account.id,
              source: descriptor.sourceId,
              part: partId,
              ingest_token: issued.token,
              push_url: `http://${deps.host}:${deps.port}`,
            },
          },
        );
      }
      return settledSetup(`Connected ${descriptor.displayName}.`, {
        detail: { account_id: account.id, source: descriptor.sourceId, part: partId },
      });
    }

    if (descriptor.auth.kind !== 'oauth2' && descriptor.auth.kind !== 'custom_session') {
      throw new EngineApiError('bad_request', 'This source does not use interactive sign-in.');
    }

    const cancelled = () =>
      settledSetup(`Sign-in for ${descriptor.displayName} was cancelled or expired.`);
    const record = lifecycle.beginRecord(descriptor.sourceId, op.account_id);
    try {
      return await lifecycle.withSourceLock(descriptor.sourceId, async () => {
        if (!(await lifecycle.ensureLive(record))) return cancelled();
        const existing = op.account_id
          ? await requireAccount(op.account_id, descriptor.sourceId)
          : undefined;
        if (!(await lifecycle.ensureLive(record))) return cancelled();
        if (descriptor.auth.kind === 'oauth2') {
          const step = await oauth.begin(record, descriptor, descriptor.auth);
          if (!step) return cancelled();
          const summary =
            step.kind === 'owner_step'
              ? `Register app credentials for ${descriptor.displayName} at the terminal before connecting.`
              : `Open the sign-in address on this machine to connect ${descriptor.displayName}.`;
          return settledSetup(summary, { signIn: step });
        }
        const res = await sessions.begin(record, descriptor, existing);
        return settledSetup(res.summary, { signIn: res.signIn, detail: res.detail });
      });
    } catch (err) {
      await lifecycle.end(record);
      throw toTypedError(err, 'Could not start source sign-in.');
    }
  }

  async function handleDisconnect(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    const rawSource =
      typeof op.source === 'string' && op.source.trim() ? op.source.trim() : undefined;
    lifecycle.cancelPending(rawSource, op.account_id);

    const sourceId =
      rawSource ??
      (op.account_id
        ? (await requireAccount(op.account_id)).source
        : (() => {
            throw new EngineApiError(
              'bad_request',
              'disconnect_source requires account_id or source.',
            );
          })());

    return lifecycle.withSourceLock(sourceId, async () => {
      const account = await resolveDisconnectTarget(op);
      lifecycle.cancelPending(account.source, account.id);
      const descriptor = getDescriptor(account.source);
      let summary = `Disconnected ${account.display_name}. Held items remain searchable.`;

      const credAccountId = resolveCredentialAccountId(account);
      const isPrimaryCredentialOwner = credAccountId === account.id;

      if (descriptor?.auth.kind === 'oauth2' && isPrimaryCredentialOwner) {
        const rev = await oauth.revoke(descriptor, descriptor.auth, account.id);
        summary =
          rev === 'confirmed'
            ? `Disconnected ${account.display_name} and confirmed provider revocation. Held items remain searchable.`
            : `Disconnected ${account.display_name} here. Held items remain searchable. Provider revocation was not confirmed; remove this app's access in the provider's settings.`;
      } else if (descriptor?.auth.kind === 'custom_session') {
        const unlinked = await sessions.revoke(account.id);
        if (!unlinked.ok) {
          return settledSetup(
            `Could not disconnect ${descriptor.displayName}: not unlinked (${unlinked.reason}).`,
          );
        }
        summary = `Disconnected ${descriptor.displayName} here, held items stay searchable, and if the app still lists this device, remove it there.`;
      }

      if (isPrimaryCredentialOwner) {
        const keys = await deps.credentialStore.listKeys(account.id);
        const owned = keys.filter((k) => k === account.id || k.startsWith(`${account.id}.`));
        await Promise.all(owned.map((k) => deps.credentialStore.delete(k)));
      }
      await deps.store.updateAccountHealth(account.id, { status: 'paused', next_attempt_at: null });
      if (isPrimaryCredentialOwner) {
        const siblings = await deps.store.listAccounts({ source: account.source });
        for (const sib of siblings) {
          if (sib.id !== account.id && resolveCredentialAccountId(sib) === account.id) {
            await deps.store.updateAccountHealth(sib.id, {
              status: 'paused',
              next_attempt_at: null,
            });
          }
        }
      }
      void deps.queue.refreshSchedule?.().catch(() => undefined);
      return settledSetup(summary);
    });
  }

  async function syncOneAccount(account: Account): Promise<SyncEntry> {
    const base = { account_id: account.id, source: account.source };
    if (account.status === 'paused')
      return { ...base, outcome: 'not_connected', reason: 'disconnected' };
    if (account.status === 'auth_error' || account.status === 'needs_owner') {
      return { ...base, outcome: 'not_connected', reason: 'auth_expired' };
    }
    if (activeSyncIds.has(account.id)) return { ...base, outcome: 'already_syncing' };
    activeSyncIds.add(account.id);
    try {
      const report = await deps.queue.requestFreshness(
        { account_id: account.id, source: account.source },
        { force: true },
      );
      return classifyFreshness(account, report);
    } catch {
      return { ...base, outcome: 'failed', reason: 'transient' };
    } finally {
      activeSyncIds.delete(account.id);
    }
  }

  async function handleSyncNow(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    if (op.account_id) {
      const account = await requireAccount(op.account_id, op.source);
      const entry = await syncOneAccount(account);
      return settledSetup(summarizeSingleSync(account, entry), { detail: { accounts: [entry] } });
    }
    if (op.source && !getDescriptor(op.source)) {
      throw new EngineApiError('not_found', 'Unknown source.');
    }
    const accounts = await deps.store.listAccounts(op.source ? { source: op.source } : undefined);
    if (accounts.length === 0) return settledSetup('No connected accounts to sync.');
    const entries = await Promise.all(accounts.map(syncOneAccount));
    const summary =
      accounts.length === 1
        ? summarizeSingleSync(accounts[0]!, entries[0]!)
        : summarizeMultiSync(entries);
    return settledSetup(summary, { detail: { accounts: entries } });
  }

  async function handleRenameSource(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    const accountId = typeof op.account_id === 'string' ? op.account_id.trim() : '';
    const displayName = typeof op.display_name === 'string' ? op.display_name.trim() : '';
    if (!accountId) throw new EngineApiError('bad_request', 'rename_source requires account_id.');
    if (!displayName) {
      throw new EngineApiError('bad_request', 'rename_source requires a non-empty display_name.');
    }
    if (!deps.store.renameAccount) {
      throw new EngineApiError('engine_unavailable', 'Account rename is not supported by store.');
    }
    const updated = await deps.store.renameAccount(accountId, displayName);
    if (!updated) throw new EngineApiError('not_found', 'Account not found.');
    return settledSetup(`Renamed source to "${updated.display_name}".`, {
      detail: { account_id: updated.id, display_name: updated.display_name },
    });
  }

  async function handleSetFolderSyncMode(
    op: ManageSetupOp,
    tap: TapProof,
  ): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    const rawMode = op.sync_mode;
    if (
      rawMode !== 'full' &&
      rawMode !== 'names_only' &&
      rawMode !== 'skip' &&
      rawMode !== 'inherit'
    ) {
      throw new EngineApiError(
        'bad_request',
        'set_folder_sync_mode requires sync_mode of full, names_only, skip, or inherit.',
      );
    }
    if (!deps.store.setFolderSyncMode) {
      throw new EngineApiError(
        'engine_unavailable',
        'Folder sync_mode updates are not supported by store.',
      );
    }
    const rawFolderId = typeof op.folder_id === 'string' ? op.folder_id.trim() : '';
    const rawFolder = typeof op.folder === 'string' ? op.folder.trim() : '';
    let folderId = rawFolderId;
    if (!folderId) {
      if (!rawFolder) {
        throw new EngineApiError(
          'bad_request',
          'set_folder_sync_mode requires folder_id or folder.',
        );
      }
      if (!deps.store.findFolderByTarget) {
        throw new EngineApiError('engine_unavailable', 'Folder lookup is not supported by store.');
      }
      const found = await deps.store.findFolderByTarget({
        ...(op.account_id ? { account_id: op.account_id } : {}),
        ...(op.source ? { source: op.source } : {}),
        folder: rawFolder,
      });
      if (!found) throw new EngineApiError('not_found', `Folder or label not found: ${rawFolder}`);
      folderId = found.id;
    }
    const nextMode = rawMode === 'inherit' ? null : rawMode;
    const prevAccount =
      op.account_id && deps.store.getAccount ? await deps.store.getAccount(op.account_id) : null;
    const prevCursorJson = prevAccount?.cursor_json ?? null;
    const updated = await deps.store.setFolderSyncMode(folderId, nextMode);
    if (!updated) throw new EngineApiError('not_found', 'Folder not found.');
    const afterAccount = await deps.store.getAccount(updated.account_id);
    let recrawlTriggered = false;
    if (
      afterAccount &&
      afterAccount.cursor_json !== prevCursorJson &&
      afterAccount.cursor_json.includes('"force_full_crawl":true')
    ) {
      recrawlTriggered = true;
      void deps.queue
        .requestFreshness({ account_id: updated.account_id }, { force: true })
        .catch(() => undefined);
      void deps.queue.refreshSchedule?.().catch(() => undefined);
    }
    let requeuedItems = 0;
    if ((nextMode === 'full' || nextMode === null) && deps.queue.reconcileIngestion) {
      const reconciled = await deps.queue.reconcileIngestion();
      requeuedItems = reconciled.promoted_names_only_requeued;
    }
    const label = updated.path || updated.name || updated.external_id;
    const modeLabel = updated.sync_mode ?? 'inherit';
    return settledSetup(
      `Set sync mode for "${label}" to ${modeLabel}.${recrawlTriggered ? ' Triggered a full recrawl to fetch previously skipped items.' : ''}`,
      {
        detail: {
          folder_id: updated.id,
          account_id: updated.account_id,
          external_id: updated.external_id,
          name: updated.name,
          path: updated.path,
          sync_mode: updated.sync_mode,
          ...(requeuedItems > 0 ? { requeued_items: requeuedItems } : {}),
          ...(recrawlTriggered ? { recrawl_triggered: true } : {}),
        },
      },
    );
  }

  async function handleListFolderTree(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    const accountId = typeof op.account_id === 'string' ? op.account_id.trim() : '';
    if (!accountId) {
      throw new EngineApiError('bad_request', 'list_folder_tree requires account_id.');
    }
    if (!deps.store.getFolderTreeLevel || !deps.readScope) {
      throw new EngineApiError(
        'engine_unavailable',
        'Hierarchical folder tree is not supported by store.',
      );
    }
    const parentId =
      typeof op.parent_folder_id === 'string' && op.parent_folder_id.trim()
        ? op.parent_folder_id.trim()
        : null;
    const tree = await deps.store.getFolderTreeLevel(deps.readScope, {
      account_id: accountId,
      parent_folder_id: parentId,
      ...(typeof op.limit === 'number' && Number.isFinite(op.limit) ? { limit: op.limit } : {}),
    });
    return settledSetup(
      `Loaded ${tree.folders.length} of ${tree.total_children} folder(s) for account.`,
      { detail: { tree } },
    );
  }

  async function handlePruneFiltered(op: ManageSetupOp, tap: TapProof): Promise<ManageExecution> {
    if (tap === 'check') return { status: 'no_tap_needed' };
    if (!deps.store.pruneFilteredItems) {
      throw new EngineApiError(
        'engine_unavailable',
        'Filtered item pruning is not supported by store.',
      );
    }
    const res = await deps.store.pruneFilteredItems({
      ...(op.source ? { source: op.source } : {}),
      ...(op.account_id ? { account_id: op.account_id } : {}),
      ...(op.folder_id ? { folder_id: op.folder_id } : {}),
      ...(op.include_junk !== undefined ? { include_junk: op.include_junk } : {}),
      ...(op.include_skipped_folders !== undefined
        ? { include_skipped_folders: op.include_skipped_folders }
        : {}),
      ...(op.dry_run !== undefined ? { dry_run: op.dry_run } : {}),
      ...(op.max_items !== undefined ? { max_items: op.max_items } : {}),
    });
    const totalMatched = res.matched_junk_items + res.matched_skipped_folder_items;
    const more = res.has_more ? ' (more items remain; re-run to continue)' : '';
    const summary = res.dry_run
      ? `Dry run: ${totalMatched} item(s) would be pruned (junk=${res.matched_junk_items}, skipped_folders=${res.matched_skipped_folder_items})${more}.`
      : `Pruned ${res.deleted_items} item(s) (junk=${res.matched_junk_items}, skipped_folders=${res.matched_skipped_folder_items})${more}.`;
    return settledSetup(summary, {
      detail: { ...res },
    });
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
      if (op.op === 'rename_source') return handleRenameSource(op, tap);
      if (op.op === 'set_folder_sync_mode') return handleSetFolderSyncMode(op, tap);
      if (op.op === 'list_folder_tree') return handleListFolderTree(op, tap);
      if (op.op === 'prune_filtered') return handlePruneFiltered(op, tap);
      return handleSyncNow(op, tap);
    },
  };

  async function storeApiKeySecret(
    request: Extract<SignInSecretRequest, { readonly kind: 'api_key' }>,
  ): Promise<void> {
    const source = typeof request.source === 'string' ? request.source.trim() : '';
    const apiKey = typeof request.api_key === 'string' ? request.api_key.trim() : '';
    if (!source || !apiKey) {
      throw new EngineApiError('bad_request', 'Source and API key are required.');
    }
    const descriptor = getDescriptor(source);
    if (!descriptor) throw new EngineApiError('not_found', 'Unknown source.');
    if (descriptor.auth.kind !== 'api_key') {
      throw new EngineApiError('bad_request', 'Source does not use API key authentication.');
    }
    const partId = descriptor.parts[0]?.partId ?? 'default';

    await lifecycle.withSourceLock(source, async () => {
      const existing = request.account_id
        ? await requireAccount(request.account_id, source)
        : undefined;
      const accountId = existing?.id ?? `acct_${randomUUID()}`;
      const credKey = `${accountId}.api_key`;
      const prevCred = await deps.credentialStore.get(credKey);

      const rollbackCred = async () => {
        if (prevCred) await deps.credentialStore.set(credKey, prevCred.secret, prevCred.metadata);
        else await deps.credentialStore.delete(credKey);
      };

      await deps.credentialStore.set(credKey, apiKey);
      let identified: {
        readonly external_account_id: string;
        readonly display_name: string;
      } | null = null;
      try {
        const runIdentify = async (
          connector: Connector,
          ctx: Parameters<NonNullable<Connector['identify']>>[0],
        ) => (connector.identify ? await connector.identify(ctx) : null);
        identified = existing
          ? await deps.queue.withConnector(accountId, runIdentify)
          : await deps.queue.withPendingConnector(source, partId, accountId, runIdentify);
      } catch (err) {
        await rollbackCred();
        console.error(
          '[olympus-engine] api_key identify failed for',
          source,
          err instanceof Error ? err.message : 'unknown error',
        );
        throw new EngineApiError('unauthorized', 'API token was rejected by the source.');
      }

      const displayName =
        request.display_name?.trim() ||
        identified?.display_name ||
        existing?.display_name ||
        descriptor.displayName;
      const externalId =
        identified?.external_account_id || existing?.external_account_id || accountId;

      try {
        await deps.store.upsertAccount({
          id: accountId,
          source,
          part: existing?.part ?? partId,
          external_account_id: externalId,
          display_name: displayName,
          status: 'active',
          ...(existing ? { config_json: existing.config_json } : {}),
        });
        await deps.store.updateAccountHealth(accountId, {
          status: 'active',
          consecutive_failures: 0,
          last_error: null,
          next_attempt_at: null,
        });
      } catch (err) {
        await rollbackCred();
        throw err;
      }

      // Trigger initial sync in the background so items start arriving immediately.
      void deps.queue
        .requestFreshness({ account_id: accountId, source }, { force: true })
        .catch(() => undefined);
      void deps.queue.refreshSchedule?.().catch(() => undefined);
    });
  }

  const { openSignIn, completeCallback } = oauth;
  const storeSecret = async (request: SignInSecretRequest): Promise<void> => {
    if (request.kind === 'api_key') return storeApiKeySecret(request);
    return oauth.storeSecret(request);
  };
  return { executor, signInDoor: { openSignIn, completeCallback, storeSecret } };
}
