// Custom-session sign-in lifecycle (begin, complete, validate, revoke) routed strictly through
// Queue.withConnector (Lane L16, Amendments 46 part 5, 51). Builds no ConnectorLocal or session store.

import { randomUUID } from 'node:crypto';
import {
  isCustomSessionContext,
  type Account,
  type AuthBeginResult,
  type CustomSessionAuth,
  type CustomSessionContext,
  type Queue,
  type SourceDescriptor,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import type { SignInStep } from '../engine/api-types.ts';
import { restoreCredentials, snapshotCredentials } from './oauth.ts';
import type { AccountLock, SourceOperationsDeps } from './types.ts';

const UNPAIRED_CONFIG = '{"unpaired":true}';

interface PendingPairing {
  readonly accountId: string;
  readonly sessionId: string;
  readonly step: SignInStep;
  readonly expiresAt: number;
  cancelled: boolean;
}

export interface SessionStepOutcome {
  readonly summary: string;
  readonly signIn?: SignInStep;
}

function toStep(begun: AuthBeginResult): SignInStep | undefined {
  return (begun.kind === 'qr' || begun.kind === 'code') && begun.data
    ? { kind: 'show_code', form: begun.kind, code: begun.data }
    : undefined;
}

async function runSession<T>(
  queue: Pick<Queue, 'withConnector'>,
  accountId: string,
  fn: (sessionAuth: CustomSessionAuth, ctx: CustomSessionContext) => Promise<T>,
): Promise<T> {
  return queue.withConnector(accountId, async (connector, ctx) => {
    if (!connector.session || !isCustomSessionContext(ctx)) {
      throw new EngineApiError('bad_request', 'Connector has no custom session sign-in handler.');
    }
    return fn(connector.session, ctx);
  });
}

export function createSessionCoordinator(
  deps: SourceOperationsDeps & { readonly withAccountLock: AccountLock },
) {
  const pendingByKey = new Map<string, PendingPairing>();
  const keyOf = (sourceId: string, accountId: string): string => `${sourceId}\0${accountId}`;
  const prune = (now: number): void => {
    for (const [key, entry] of pendingByKey) {
      if (now >= entry.expiresAt || entry.cancelled) pendingByKey.delete(key);
    }
  };

  async function resolvePairingAccount(
    descriptor: SourceDescriptor,
    existingAccount?: Account,
  ): Promise<Account> {
    if (existingAccount) return existingAccount;
    const paused = await deps.store.listAccounts({
      source: descriptor.sourceId,
      status: 'paused',
    });
    const reusable = paused.find((a) => a.config_json === UNPAIRED_CONFIG);
    if (reusable) return reusable;
    const accountId = `acct_${randomUUID()}`;
    return deps.store.upsertAccount({
      id: accountId,
      source: descriptor.sourceId,
      part: descriptor.parts[0]?.partId ?? 'default',
      external_account_id: accountId,
      display_name: descriptor.displayName,
      status: 'paused',
      config_json: UNPAIRED_CONFIG,
    });
  }

  return {
    hasPending(sourceId: string, accountId: string): boolean {
      prune(deps.nowMs());
      return pendingByKey.has(keyOf(sourceId, accountId));
    },

    async begin(
      descriptor: SourceDescriptor,
      existingAccount?: Account,
    ): Promise<SessionStepOutcome> {
      const now = deps.nowMs();
      prune(now);
      const target = await resolvePairingAccount(descriptor, existingAccount);
      const begun = await runSession(deps.queue, target.id, (sessionAuth, ctx) =>
        sessionAuth.begin(ctx),
      );
      const key = keyOf(descriptor.sourceId, target.id);
      const prior = pendingByKey.get(key);
      if (prior) {
        prior.cancelled = true;
        pendingByKey.delete(key);
      }
      const step = toStep(begun);
      if (step) {
        pendingByKey.set(key, {
          accountId: target.id,
          sessionId: begun.sessionId,
          step,
          expiresAt: now + deps.limits.APPROVAL_EXPIRY_MS,
          cancelled: false,
        });
      }
      return {
        summary: begun.prompt || `Follow the pairing step for ${descriptor.displayName}.`,
        ...(step ? { signIn: step } : {}),
      };
    },

    async complete(
      descriptor: SourceDescriptor,
      existingAccount: Account,
    ): Promise<SessionStepOutcome | null> {
      const key = keyOf(descriptor.sourceId, existingAccount.id);
      return deps.withAccountLock(existingAccount.id, async () => {
        prune(deps.nowMs());
        const pending = pendingByKey.get(key);
        if (!pending) return null;

        const sessionPrefix = `${existingAccount.id}.session.`;
        const previousCreds = await snapshotCredentials(
          deps.credentialStore,
          await deps.credentialStore.listKeys(sessionPrefix),
        );
        const rollbackCreds = async (): Promise<void> =>
          restoreCredentials(deps.credentialStore, previousCreds, [
            ...previousCreds.keys(),
            ...(await deps.credentialStore.listKeys(sessionPrefix)),
          ]);
        const abandon = async (): Promise<void> => {
          pendingByKey.delete(key);
          await rollbackCreds();
        };

        const run = () =>
          runSession(deps.queue, pending.accountId, async (sessionAuth, ctx) => {
            const completed = await sessionAuth.complete(ctx, { sessionId: pending.sessionId });
            if (completed.status !== 'ok') return { phase: 'complete' as const, result: completed };
            const validated = await sessionAuth.validate(ctx);
            return { phase: 'validate' as const, completed, result: validated };
          });

        let outcome: Awaited<ReturnType<typeof run>>;
        try {
          outcome = await run();
        } catch (err) {
          await rollbackCreds();
          throw err;
        }

        if (outcome.result.status === 'needs_owner') {
          await rollbackCreds();
          return {
            summary: outcome.result.message ?? `Waiting for pairing on ${descriptor.displayName}.`,
            signIn: pending.step,
          };
        }
        if (pending.cancelled || deps.nowMs() >= pending.expiresAt) {
          await abandon();
          return null;
        }
        if (outcome.phase !== 'validate' || outcome.result.status !== 'ok') {
          await abandon();
          return {
            summary: `Sign-in for ${descriptor.displayName} expired. Reconnect to try again.`,
          };
        }

        const current = await deps.store.getAccount(existingAccount.id);
        if (!current) {
          await abandon();
          return null;
        }

        const nextDisplayName = outcome.completed.display_name ?? current.display_name;
        const nextConfig = current.config_json === UNPAIRED_CONFIG ? '{}' : current.config_json;
        const needsName = nextDisplayName !== current.display_name;
        const needsHealth =
          current.consecutive_failures !== 0 ||
          current.last_error !== null ||
          current.next_attempt_at !== null;
        const baseAccount = {
          id: current.id,
          source: current.source,
          part: current.part,
          external_account_id: current.external_account_id,
        };
        let upserted = false;
        try {
          if (needsName) {
            await deps.store.upsertAccount({
              ...baseAccount,
              display_name: nextDisplayName,
              status: 'active',
              config_json: nextConfig,
            });
            upserted = true;
          }
          if (!needsName || needsHealth) {
            await deps.store.updateAccountHealth(current.id, {
              status: 'active',
              config_json: nextConfig,
              consecutive_failures: 0,
              last_error: null,
              next_attempt_at: null,
            });
          }
        } catch (err) {
          if (upserted) {
            await deps.store
              .upsertAccount({
                ...baseAccount,
                display_name: current.display_name,
                status: current.status,
                cursor_json: current.cursor_json,
                config_json: current.config_json,
              })
              .catch(() => undefined);
          }
          await rollbackCreds();
          throw err;
        }

        pendingByKey.delete(key);
        return { summary: `Connected ${descriptor.displayName}.`, signIn: { kind: 'done' } };
      });
    },

    async revoke(accountId: string) {
      this.cancelForAccount(accountId);
      try {
        await runSession(deps.queue, accountId, (sessionAuth, ctx) => sessionAuth.revoke(ctx));
        return { ok: true as const };
      } catch {
        return { ok: false as const, reason: 'helper_failed' as const };
      }
    },

    cancelForAccount(accountId: string): void {
      for (const [key, entry] of pendingByKey) {
        if (entry.accountId === accountId) {
          entry.cancelled = true;
          pendingByKey.delete(key);
        }
      }
    },
  };
}
