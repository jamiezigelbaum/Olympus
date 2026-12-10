// Custom-session sign-in adapter (begin, finish, revoke) routed strictly through Queue.withConnector
// and Queue.withPendingConnector (Lane L16, Amendments 46 part 5, 51, 57). Delegates lifecycle state,
// end, and commit to SignInLifecycle.

import {
  isCustomSessionContext,
  type Account,
  type AuthBeginResult,
  type AuthSessionState,
  type Connector,
  type ConnectorContext,
  type CredentialRecord,
  type CustomSessionAuth,
  type CustomSessionContext,
  type CustomSessionStore,
  type SourceDescriptor,
  type Store,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import type { SignInStep } from '../engine/api-types.ts';
import type { SourceOperationsDeps } from './executor.ts';
import {
  activateAccount,
  applyCredentialWrites,
  clearSessionKeys,
  snapshotCredentials,
  toTypedError,
  type SignInLifecycle,
  type SignInRecord,
  type StagedWrite,
} from './sign-in.ts';

export interface SessionStepOutcome {
  readonly summary: string;
  readonly signIn?: SignInStep;
  readonly detail?: Readonly<Record<string, unknown>>;
}

const safePart = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_');

async function nextAccountId(store: Store, sourceId: string, partId: string): Promise<string> {
  const accounts = await store.listAccounts({ source: sourceId });
  const taken = new Set(accounts.map((a) => a.id));
  const prefix = `acct_${safePart(sourceId)}_${safePart(partId)}_`;
  let index = accounts.length + 1;
  while (taken.has(`${prefix}${index}`)) index += 1;
  return `${prefix}${index}`;
}

const toStep = (begun: AuthBeginResult): SignInStep | undefined =>
  (begun.kind === 'qr' || begun.kind === 'code') && begun.data
    ? { kind: 'show_code', form: begun.kind, code: begun.data }
    : undefined;

function createStagingSessionStore(
  previous: ReadonlyMap<string, CredentialRecord | null>,
  accountId: string,
): { store: CustomSessionStore; writes: StagedWrite[] } {
  const prefix = `${accountId}.session.`;
  const state = new Map<string, string>();
  for (const [k, rec] of previous) {
    if (rec && k.startsWith(prefix)) state.set(k.slice(prefix.length), rec.secret);
  }
  const writes: StagedWrite[] = [];
  return {
    writes,
    store: {
      get: async (key) => state.get(key) ?? null,
      set: async (key, value) => {
        state.set(key, value);
        writes.push({ key: `${prefix}${key}`, secret: value, metadata: { account_id: accountId } });
      },
      delete: async (key) => {
        const existed = state.delete(key);
        writes.push({ key: `${prefix}${key}`, secret: null });
        return existed;
      },
      keys: async () => [...state.keys()],
    },
  };
}

async function completeAndValidate(
  auth: CustomSessionAuth,
  ctx: CustomSessionContext,
  sessionId: string,
): Promise<{ status: 'ok' | 'needs_owner' | 'auth_expired'; state: AuthSessionState }> {
  const completed = await auth.complete(ctx, { sessionId });
  if (completed.status !== 'ok') return { status: completed.status, state: completed };
  const validated = await auth.validate(ctx);
  return { status: validated.status, state: validated.status === 'ok' ? completed : validated };
}

export function createSessionCoordinator(
  deps: SourceOperationsDeps & { readonly lifecycle: SignInLifecycle },
) {
  const { lifecycle } = deps;

  const runSession = <T>(
    accountId: string,
    pending: { source: string; part: string } | null,
    fn: (auth: CustomSessionAuth, ctx: CustomSessionContext) => Promise<T>,
  ): Promise<T> => {
    const run = (c: Connector, ctx: ConnectorContext): Promise<T> => {
      if (!c.session || !isCustomSessionContext(ctx)) {
        throw new EngineApiError('bad_request', 'Connector has no custom session sign-in handler.');
      }
      return fn(c.session, ctx);
    };
    return pending
      ? deps.queue.withPendingConnector(pending.source, pending.part, accountId, run)
      : deps.queue.withConnector(accountId, run);
  };

  return {
    async begin(
      record: SignInRecord,
      descriptor: SourceDescriptor,
      existingAccount?: Account,
    ): Promise<SessionStepOutcome> {
      const partId = existingAccount?.part ?? descriptor.parts[0]?.partId ?? 'default';
      const cancelled = {
        summary: `Sign-in for ${descriptor.displayName} was cancelled or expired.`,
      };
      const accountId = existingAccount
        ? existingAccount.id
        : await nextAccountId(deps.store, descriptor.sourceId, partId);
      if (!(await lifecycle.ensureLive(record))) return cancelled;
      if (!existingAccount) {
        await clearSessionKeys(deps.credentialStore, accountId);
        if (!(await lifecycle.ensureLive(record))) return cancelled;
        record.undo.push(() => clearSessionKeys(deps.credentialStore, accountId));
      }

      const pending = existingAccount ? null : { source: descriptor.sourceId, part: partId };
      const begun = await runSession(accountId, pending, (auth, ctx) => auth.begin(ctx));
      if (!(await lifecycle.ensureLive(record))) return cancelled;

      const step = toStep(begun);
      if (!step) {
        await lifecycle.end(record);
        return { summary: begun.prompt || `Pairing for ${descriptor.displayName} did not start.` };
      }
      record.payload = {
        kind: 'custom_session',
        partId,
        accountId,
        sessionId: begun.sessionId,
        step,
      };
      return {
        summary: begun.prompt || `Follow the pairing step for ${descriptor.displayName}.`,
        signIn: step,
        detail: { account_id: accountId },
      };
    },

    async finish(
      descriptor: SourceDescriptor,
      record: SignInRecord,
    ): Promise<SessionStepOutcome | null> {
      if (record.payload?.kind !== 'custom_session') return null;
      const { accountId, partId, sessionId, step } = record.payload;
      return lifecycle.withSourceLock(descriptor.sourceId, async () => {
        if (!(await lifecycle.ensureLive(record))) return null;
        try {
          const isReconnect = Boolean(record.existingAccountId);
          const sessionPrefix = `${accountId}.session.`;
          const current = isReconnect ? await deps.store.getAccount(accountId) : null;
          if (isReconnect && (!current || current.source !== descriptor.sourceId)) {
            await lifecycle.end(record);
            return null;
          }
          const previousCreds = isReconnect
            ? await snapshotCredentials(
                deps.credentialStore,
                await deps.credentialStore.listKeys(sessionPrefix),
              )
            : null;
          if (!isReconnect && record.undo.length === 0)
            record.undo.push(() => clearSessionKeys(deps.credentialStore, accountId));
          if (!(await lifecycle.ensureLive(record))) return null;

          const pending = isReconnect ? null : { source: descriptor.sourceId, part: partId };
          return await runSession(accountId, pending, async (auth, ctx) => {
            const staged = previousCreds
              ? createStagingSessionStore(previousCreds, accountId)
              : null;
            const outcome = await completeAndValidate(
              auth,
              staged ? { ...ctx, sessionStore: staged.store } : ctx,
              sessionId,
            );
            if (outcome.status === 'needs_owner') {
              if (!isReconnect) {
                await clearSessionKeys(deps.credentialStore, accountId);
              }
              if (!(await lifecycle.ensureLive(record))) return null;
              return {
                summary:
                  outcome.state.message ?? `Waiting for pairing on ${descriptor.displayName}.`,
                signIn: step,
              };
            }
            if (outcome.status !== 'ok') {
              await lifecycle.end(record);
              return {
                summary: `Sign-in for ${descriptor.displayName} expired. Reconnect to try again.`,
              };
            }
            const committed = await lifecycle.commit(record, async () => {
              if (staged && previousCreds) {
                await applyCredentialWrites(
                  record,
                  deps.credentialStore,
                  previousCreds,
                  staged.writes,
                  sessionPrefix,
                );
              }
              await activateAccount(record, deps.store, current, {
                id: accountId,
                source: descriptor.sourceId,
                part: current?.part ?? partId,
                externalId:
                  current?.external_account_id ?? outcome.state.external_account_id ?? accountId,
                displayName:
                  outcome.state.display_name ?? current?.display_name ?? descriptor.displayName,
              });
            });
            return committed
              ? { summary: `Connected ${descriptor.displayName}.`, signIn: { kind: 'done' } }
              : null;
          });
        } catch (err) {
          await lifecycle.end(record);
          throw toTypedError(err, 'Could not complete source sign-in.');
        }
      });
    },

    async revoke(accountId: string) {
      try {
        await runSession(accountId, null, (auth, ctx) => auth.revoke(ctx));
        return { ok: true as const };
      } catch {
        return { ok: false as const, reason: 'helper_failed' as const };
      }
    },
  };
}
