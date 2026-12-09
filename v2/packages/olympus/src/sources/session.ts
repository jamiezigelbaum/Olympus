// Custom-session sign-in lifecycle (begin, complete, validate, revoke) routed strictly through
// Queue.withConnector (Lane L16, Amendment 46 part 5). Builds no ConnectorLocal or session store.

import { randomUUID } from 'node:crypto';
import type {
  Account,
  AuthBeginResult,
  ConnectorContext,
  CustomSessionAuth,
  CustomSessionContext,
  Limits,
  Queue,
  SourceDescriptor,
  Store,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import type { SignInStep } from '../engine/api-types.ts';
import type { AccountLock } from './types.ts';

// Narrow without casting (mirrors memory-core's isCustomSessionContext until re-exported by @olympus/memory-core).
function isCustomSessionContext(ctx: ConnectorContext): ctx is CustomSessionContext {
  return ctx.sessionStore !== undefined;
}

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

export type SessionRevokeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'helper_failed' };

function toStep(begun: AuthBeginResult): SignInStep | undefined {
  if ((begun.kind === 'qr' || begun.kind === 'code') && begun.data) {
    return { kind: 'show_code', form: begun.kind, code: begun.data };
  }
  return undefined;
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

export interface SessionCoordinator {
  hasPending(sourceId: string, accountId: string): boolean;
  begin(
    descriptor: SourceDescriptor,
    existingAccount?: Account,
    expiresAt?: number,
  ): Promise<SessionStepOutcome>;
  complete(
    descriptor: SourceDescriptor,
    existingAccount: Account,
  ): Promise<SessionStepOutcome | null>;
  revoke(accountId: string): Promise<SessionRevokeResult>;
  cancelForAccount(accountId: string): void;
}

export function createSessionCoordinator(deps: {
  readonly store: Store;
  readonly queue: Pick<Queue, 'withConnector'>;
  readonly limits: Limits;
  readonly nowMs: () => number;
  readonly withAccountLock: AccountLock;
}): SessionCoordinator {
  const pendingByKey = new Map<string, PendingPairing>();
  const keyOf = (sourceId: string, accountId: string): string => `${sourceId}\0${accountId}`;
  const prune = (now: number): void => {
    for (const [key, entry] of pendingByKey) {
      if (now >= entry.expiresAt || entry.cancelled) pendingByKey.delete(key);
    }
  };

  return {
    hasPending(sourceId, accountId): boolean {
      prune(deps.nowMs());
      return pendingByKey.has(keyOf(sourceId, accountId));
    },

    async begin(descriptor, existingAccount, approvalExpiresAt): Promise<SessionStepOutcome> {
      const now = deps.nowMs();
      prune(now);
      const accountId = existingAccount?.id ?? `acct_${randomUUID()}`;
      const begun = await runSession(deps.queue, accountId, (sessionAuth, ctx) =>
        sessionAuth.begin(ctx),
      );
      const step = toStep(begun);
      if (step && existingAccount) {
        pendingByKey.set(keyOf(descriptor.sourceId, existingAccount.id), {
          accountId: existingAccount.id,
          sessionId: begun.sessionId,
          step,
          expiresAt: approvalExpiresAt ?? now + deps.limits.APPROVAL_EXPIRY_MS,
          cancelled: false,
        });
      }
      return {
        summary: begun.prompt || `Follow the pairing step for ${descriptor.displayName}.`,
        ...(step ? { signIn: step } : {}),
      };
    },

    async complete(descriptor, existingAccount): Promise<SessionStepOutcome | null> {
      prune(deps.nowMs());
      const key = keyOf(descriptor.sourceId, existingAccount.id);
      const pending = pendingByKey.get(key);
      if (!pending || pending.cancelled || deps.nowMs() >= pending.expiresAt) {
        pendingByKey.delete(key);
        return null;
      }

      const result = await runSession(deps.queue, pending.accountId, async (sessionAuth, ctx) => {
        const completed = await sessionAuth.complete(ctx, { sessionId: pending.sessionId });
        if (completed.status !== 'ok') return { phase: 'complete' as const, result: completed };
        const validated = await sessionAuth.validate(ctx);
        return { phase: 'validate' as const, completed, result: validated };
      });

      if (result.result.status === 'needs_owner') {
        return {
          summary: result.result.message ?? `Waiting for pairing on ${descriptor.displayName}.`,
          signIn: pending.step,
        };
      }
      if (result.phase !== 'validate' || result.result.status !== 'ok') {
        pendingByKey.delete(key);
        return {
          summary: `Sign-in for ${descriptor.displayName} expired. Reconnect to try again.`,
        };
      }

      const { completed } = result;
      return deps.withAccountLock(existingAccount.id, async () => {
        if (pending.cancelled || deps.nowMs() >= pending.expiresAt) {
          pendingByKey.delete(key);
          return {
            summary: `Sign-in for ${descriptor.displayName} expired. Reconnect to try again.`,
          };
        }
        pendingByKey.delete(key);
        await deps.store.upsertAccount({
          id: existingAccount.id,
          source: descriptor.sourceId,
          part: existingAccount.part,
          external_account_id: completed.external_account_id ?? existingAccount.external_account_id,
          display_name: completed.display_name ?? existingAccount.display_name,
          status: 'active',
        });
        await deps.store.updateAccountHealth(existingAccount.id, {
          status: 'active',
          consecutive_failures: 0,
          last_error: null,
        });
        return {
          summary: `Connected ${descriptor.displayName}.`,
          signIn: { kind: 'done' },
        };
      });
    },

    async revoke(accountId): Promise<SessionRevokeResult> {
      this.cancelForAccount(accountId);
      try {
        await runSession(deps.queue, accountId, (sessionAuth, ctx) => sessionAuth.revoke(ctx));
        return { ok: true };
      } catch {
        return { ok: false, reason: 'helper_failed' };
      }
    },

    cancelForAccount(accountId): void {
      for (const [key, entry] of pendingByKey) {
        if (entry.accountId === accountId) {
          entry.cancelled = true;
          pendingByKey.delete(key);
        }
      }
    },
  };
}
