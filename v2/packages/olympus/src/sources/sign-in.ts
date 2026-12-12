// Unified sign-in lifecycle: one record per begun sign-in, one end function, one commit function,
// one per-source lock, and shared credential/account commit helpers (Lane L16, Amendments 51, 57).

import { isDeepStrictEqual } from 'node:util';
import type {
  Account,
  CredentialMetadata,
  CredentialRecord,
  CredentialStore,
  Limits,
  Store,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import type { SignInStep } from '../engine/api-types.ts';

export type SignInPayload =
  | {
      readonly kind: 'oauth2';
      openToken: string | null;
      state: string | null;
      readonly authorizeUrl: string;
      readonly redirectUri: string;
      readonly codeVerifier?: string;
      readonly clientId: string;
      readonly clientSecret?: string;
      readonly provenance: 'publisher' | 'byo';
      cookieValue: string | null;
    }
  | {
      readonly kind: 'custom_session';
      readonly partId: string;
      readonly accountId: string;
      readonly sessionId: string;
      readonly step: SignInStep;
    };

export interface SignInRecord {
  readonly sourceId: string;
  readonly existingAccountId?: string;
  readonly targetKey: string;
  readonly endsAt: number;
  state: 'pending' | 'committing' | 'committed' | 'ended';
  readonly undo: (() => Promise<void>)[];
  payload: SignInPayload | null;
}

export interface StagedWrite {
  readonly key: string;
  readonly secret: string | null;
  readonly metadata?: CredentialMetadata;
}

export const toTypedError = (err: unknown, message: string): EngineApiError =>
  err instanceof EngineApiError ? err : new EngineApiError('engine_unavailable', message);

export async function snapshotCredentials(
  store: CredentialStore,
  keys: Iterable<string>,
): Promise<Map<string, CredentialRecord | null>> {
  const snap = new Map<string, CredentialRecord | null>();
  for (const key of keys) if (!snap.has(key)) snap.set(key, await store.get(key));
  return snap;
}

export async function applyCredentialWrites(
  record: SignInRecord,
  store: CredentialStore,
  previous: ReadonlyMap<string, CredentialRecord | null>,
  writes: readonly StagedWrite[],
  extraPrefix?: string,
): Promise<void> {
  const writtenKeys = writes.map((w) => w.key);
  record.undo.push(async () => {
    const extra = extraPrefix ? await store.listKeys(extraPrefix).catch(() => []) : [];
    for (const key of new Set([...previous.keys(), ...writtenKeys, ...extra])) {
      const prev = previous.get(key) ?? null;
      const curr = await store.get(key).catch(() => null);
      if (
        prev === null
          ? curr === null
          : curr !== null &&
            curr.secret === prev.secret &&
            isDeepStrictEqual(curr.metadata, prev.metadata)
      ) {
        continue;
      }
      await (prev ? store.set(key, prev.secret, prev.metadata) : store.delete(key)).catch(
        () => undefined,
      );
    }
  });
  for (const w of writes) {
    if (w.secret !== null) await store.set(w.key, w.secret, w.metadata);
    else await store.delete(w.key);
  }
}

export async function activateAccount(
  record: SignInRecord,
  store: Store,
  current: Account | null,
  next: { id: string; source: string; part: string; externalId: string; displayName: string },
): Promise<void> {
  const base = {
    id: current?.id ?? next.id,
    source: current?.source ?? next.source,
    part: current?.part ?? next.part,
    external_account_id: current?.external_account_id ?? next.externalId,
  };
  if (!current) {
    await store.upsertAccount({ ...base, display_name: next.displayName, status: 'active' });
    return;
  }
  const needsName = next.displayName !== current.display_name;
  const needsHealth =
    current.consecutive_failures !== 0 ||
    current.last_error !== null ||
    current.next_attempt_at !== null;
  if (needsName) {
    await store.upsertAccount({
      ...base,
      display_name: next.displayName,
      status: 'active',
      config_json: current.config_json,
    });
    record.undo.push(async () => {
      await store.upsertAccount({
        ...base,
        display_name: current.display_name,
        status: current.status,
        cursor_json: current.cursor_json,
        config_json: current.config_json,
      });
    });
  }
  if (!needsName || needsHealth) {
    await store.updateAccountHealth(current.id, {
      status: 'active',
      consecutive_failures: 0,
      last_error: null,
      next_attempt_at: null,
    });
  }
}

export async function clearSessionKeys(store: CredentialStore, accountId: string): Promise<void> {
  for (const key of await store.listKeys(`${accountId}.session.`)) await store.delete(key);
}

export function createSignInLifecycle(deps: {
  readonly limits: Limits;
  readonly nowMs: () => number;
}) {
  const records = new Set<SignInRecord>();
  const locks = new Map<string, Promise<void>>();
  const isLive = (r: SignInRecord): boolean => r.state === 'pending' && deps.nowMs() < r.endsAt;

  const drop = (r: SignInRecord): void => {
    r.state = 'ended';
    records.delete(r);
  };

  const prune = (): void => {
    const now = deps.nowMs();
    for (const r of records) if (r.state === 'pending' && now >= r.endsAt) drop(r);
  };

  const end = async (record: SignInRecord): Promise<void> => {
    if (record.state === 'committed') return;
    drop(record);
    while (record.undo.length > 0) await record.undo.pop()!().catch(() => undefined);
  };

  return {
    end,

    async ensureLive(record: SignInRecord): Promise<boolean> {
      if (isLive(record)) return true;
      await end(record);
      return false;
    },

    async withSourceLock<T>(sourceId: string, fn: () => Promise<T>): Promise<T> {
      const prev = locks.get(sourceId) ?? Promise.resolve();
      const gate = Promise.withResolvers<void>();
      const tail = prev.then(() => gate.promise);
      locks.set(sourceId, tail);
      await prev;
      try {
        return await fn();
      } finally {
        gate.resolve();
        if (locks.get(sourceId) === tail) locks.delete(sourceId);
      }
    },

    beginRecord(sourceId: string, existingAccountId?: string): SignInRecord {
      prune();
      const targetKey = existingAccountId ? `acct:${existingAccountId}` : `src:${sourceId}`;
      for (const r of records) if (r.state === 'pending' && r.targetKey === targetKey) drop(r);
      const record: SignInRecord = {
        sourceId,
        existingAccountId,
        targetKey,
        endsAt: deps.nowMs() + deps.limits.APPROVAL_EXPIRY_MS,
        state: 'pending',
        undo: [],
        payload: null,
      };
      records.add(record);
      return record;
    },

    findLive(match: (record: SignInRecord) => boolean): SignInRecord | null {
      prune();
      for (const r of records) if (isLive(r) && match(r)) return r;
      return null;
    },

    cancelPending(sourceId?: string, accountId?: string): void {
      prune();
      for (const r of records) {
        if (r.state !== 'pending') continue;
        const hit = accountId
          ? r.existingAccountId === accountId ||
            (r.payload?.kind === 'custom_session' && r.payload.accountId === accountId)
          : Boolean(sourceId && r.sourceId === sourceId);
        if (hit) drop(r);
      }
    },

    async commit(record: SignInRecord, write: () => Promise<void>): Promise<boolean> {
      if (!isLive(record)) {
        await end(record);
        return false;
      }
      record.state = 'committing';
      try {
        await write();
      } catch (err) {
        await end(record);
        throw err;
      }
      record.state = 'committed';
      records.delete(record);
      record.undo.length = 0;
      return true;
    },
  };
}

export type SignInLifecycle = ReturnType<typeof createSignInLifecycle>;
