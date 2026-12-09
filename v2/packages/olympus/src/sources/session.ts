// Custom-session sign-in lifecycle (begin, complete, validate, revoke) and safe pairing local handle
// (Lane L16, Amendments 17, 35, 44). Never reads bridge files directly; delegates to connector.session.

import { randomUUID } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type Account,
  type AuthBeginResult,
  type Connector,
  type ConnectorLocal,
  type ConnectorLocalEntry,
  type CredentialStore,
  type CustomSessionContext,
  type CustomSessionStore,
  type Limits,
  type SourceLocalSpec,
  type Store,
  accountHelperFolder,
  checkLocalRelPath,
} from '@olympus/memory-core';
import { EngineApiError } from '../contracts.ts';
import type { SignInStep } from '../engine/api-types.ts';
import type { LocalHandleFactory } from './types.ts';

interface PendingPairing {
  readonly accountId: string;
  readonly existingAccountId?: string;
  readonly sessionId: string;
  readonly step: SignInStep;
  readonly expiresAt: number;
}

export interface SessionStepOutcome {
  readonly summary: string;
  readonly signIn?: SignInStep;
}

export function createCustomSessionStore(
  credentialStore: CredentialStore,
  accountId: string,
): CustomSessionStore {
  const prefix = `${accountId}.session.`;
  return {
    get: async (key) => (await credentialStore.get(`${prefix}${key}`))?.secret ?? null,
    set: (key, value) => credentialStore.set(`${prefix}${key}`, value, { account_id: accountId }),
    delete: (key) => credentialStore.delete(`${prefix}${key}`),
    keys: async () => (await credentialStore.listKeys(prefix)).map((k) => k.slice(prefix.length)),
  };
}

const errCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined;

const fail = (outcome: 'item_bad' | 'transient', message: string) => ({
  ok: false as const,
  outcome,
  message,
});

async function walkNoSymlinks(rootDir: string, segments: readonly string[], expectDir: boolean) {
  let current = rootDir;
  let st: Stats;
  try {
    st = await lstat(current);
  } catch (err) {
    const c = errCode(err);
    return fail(c === 'ENOENT' || c === 'ENOTDIR' ? 'item_bad' : 'transient', 'helper unavailable');
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return fail('item_bad', 'invalid helper folder');

  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    try {
      st = await lstat(current);
    } catch (err) {
      const c = errCode(err);
      return fail(c === 'ENOENT' || c === 'ENOTDIR' ? 'item_bad' : 'transient', 'path unavailable');
    }
    if (st.isSymbolicLink()) return fail('item_bad', 'symbolic links are not allowed');
    const isLast = i === segments.length - 1;
    if ((!isLast || expectDir) && !st.isDirectory()) return fail('item_bad', 'not a directory');
    if (isLast && !expectDir && !st.isFile()) return fail('item_bad', 'not a regular file');
  }
  return { ok: true as const, fullPath: current, stat: st };
}

function createPairingLocalHandle(
  dataDir: string,
  accountId: string,
  localSpec: SourceLocalSpec,
  limits: Limits,
): ConnectorLocal {
  const rootDir = accountHelperFolder(dataDir, accountId);

  const handle: ConnectorLocal = {
    async list(rel) {
      if (checkLocalRelPath(rel, false) !== null || rel !== localSpec.handover) {
        return { outcome: 'item_bad', message: 'list is allowed only for handover' };
      }
      const target = await walkNoSymlinks(rootDir, rel.split('/'), true);
      if (!target.ok) return { outcome: target.outcome, message: target.message };
      let names: string[];
      try {
        names = await readdir(target.fullPath);
      } catch {
        return { outcome: 'transient', message: 'cannot list handover directory' };
      }
      const entries: ConnectorLocalEntry[] = [];
      for (const name of names) {
        if (name.startsWith('.')) continue;
        let st: Stats;
        try {
          st = await lstat(join(target.fullPath, name));
        } catch (err) {
          if (errCode(err) === 'ENOENT') continue;
          return { outcome: 'transient', message: 'cannot stat handover entry' };
        }
        const isFile = !st.isSymbolicLink() && st.isFile();
        const kind = st.isSymbolicLink()
          ? 'other'
          : isFile
            ? 'file'
            : st.isDirectory()
              ? 'dir'
              : 'other';
        entries.push({
          name,
          kind,
          size_bytes: isFile ? st.size : null,
          modified_ms: isFile ? Math.floor(st.mtimeMs) : null,
        });
      }
      entries.sort((a, b) =>
        Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8')),
      );
      return { outcome: 'ok', entries };
    },

    async read(rel) {
      const err = checkLocalRelPath(rel, false);
      if (err !== null) return { outcome: 'item_bad', message: err };
      const maxBytes = limits.EXTRACT_MAX_FILE_BYTES;
      const target = await walkNoSymlinks(rootDir, rel.split('/'), false);
      if (!target.ok) return { outcome: target.outcome, message: target.message };
      if (target.stat.size > maxBytes) {
        return { outcome: 'item_bad', message: 'file exceeds EXTRACT_MAX_FILE_BYTES' };
      }
      let fh: Awaited<ReturnType<typeof open>> | undefined;
      try {
        fh = await open(target.fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const st = await fh.stat();
        if (!st.isFile() || st.size > maxBytes) {
          return { outcome: 'item_bad', message: 'invalid or oversized local file' };
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        let chunkSize = Math.min(Math.max(st.size, 1) + 1, maxBytes + 1);
        while (total <= maxBytes) {
          const remaining = maxBytes + 1 - total;
          const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
          const { bytesRead } = await fh.read(buf, 0, buf.length, null);
          if (bytesRead === 0) break;
          total += bytesRead;
          if (total > maxBytes)
            return { outcome: 'item_bad', message: 'file exceeds EXTRACT_MAX_FILE_BYTES' };
          chunks.push(buf.subarray(0, bytesRead));
          chunkSize = Math.min(chunkSize * 2, remaining);
        }
        return {
          outcome: 'ok',
          bytes: Buffer.concat(chunks, total),
          modified_ms: Math.floor(st.mtimeMs),
        };
      } catch (e) {
        const c = errCode(e);
        return {
          outcome: c === 'ENOENT' || c === 'ELOOP' ? 'item_bad' : 'transient',
          message: 'cannot read local file',
        };
      } finally {
        await fh?.close().catch(() => undefined);
      }
    },

    async remove() {
      return { outcome: 'item_bad', message: 'remove is unavailable during sign-in' };
    },
    async run() {
      return { outcome: 'item_bad', message: 'helper action unavailable during sign-in' };
    },
  };
  return Object.freeze(handle);
}

function toStep(begun: AuthBeginResult): SignInStep | undefined {
  if ((begun.kind === 'qr' || begun.kind === 'code') && begun.data) {
    return { kind: 'show_code', form: begun.kind, code: begun.data };
  }
  return undefined;
}

export interface SessionCoordinator {
  hasPending(sourceId: string, accountId?: string): boolean;
  begin(connector: Connector, existingAccount?: Account): Promise<SessionStepOutcome>;
  complete(connector: Connector, existingAccount?: Account): Promise<SessionStepOutcome>;
  revoke(connector: Connector, accountId: string): Promise<void>;
  cancelForAccount(accountId: string): void;
}

export function createSessionCoordinator(deps: {
  readonly store: Store;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly dataDir: string;
  readonly nowMs: () => number;
  readonly localForAccount?: LocalHandleFactory;
}): SessionCoordinator {
  const pendingByKey = new Map<string, PendingPairing>();
  const keyOf = (sourceId: string, accountId?: string): string => `${sourceId}\0${accountId ?? ''}`;
  const prune = (now: number): void => {
    for (const [key, entry] of pendingByKey) {
      if (now >= entry.expiresAt) pendingByKey.delete(key);
    }
  };

  const buildContext = (connector: Connector, accountId: string): CustomSessionContext => {
    const signal = AbortSignal.timeout(deps.limits.HELPER_COMMAND_STALL_MS);
    const localSpec = connector.descriptor.local;
    const local = localSpec
      ? deps.localForAccount
        ? deps.localForAccount(accountId, localSpec, signal)
        : createPairingLocalHandle(deps.dataDir, accountId, localSpec, deps.limits)
      : undefined;
    return {
      accountId,
      sourceId: connector.descriptor.sourceId,
      partId: connector.descriptor.parts[0]?.partId ?? 'default',
      signal,
      limits: deps.limits,
      nowMs: deps.nowMs,
      http: async () => ({
        outcome: 'item_bad',
        status: 400,
        message: 'HTTP unavailable during pairing',
      }),
      getCursor: async () => ({}),
      isKnownExternalId: async () => false,
      emit: async () => ({ accepted: 0 }),
      sessionStore: createCustomSessionStore(deps.credentialStore, accountId),
      ...(local ? { local } : {}),
    };
  };

  const requireSession = (connector: Connector) => {
    if (!connector.session) {
      throw new EngineApiError('bad_request', 'Connector has no custom session sign-in handler.');
    }
    return connector.session;
  };

  return {
    hasPending(sourceId, accountId): boolean {
      prune(deps.nowMs());
      return pendingByKey.has(keyOf(sourceId, accountId));
    },

    async begin(connector, existingAccount): Promise<SessionStepOutcome> {
      const sessionAuth = requireSession(connector);
      const now = deps.nowMs();
      prune(now);
      const accountId = existingAccount?.id ?? `acct_${randomUUID()}`;
      const begun = await sessionAuth.begin(buildContext(connector, accountId));
      const step = toStep(begun);
      if (step) {
        pendingByKey.set(keyOf(connector.descriptor.sourceId, existingAccount?.id), {
          accountId,
          existingAccountId: existingAccount?.id,
          sessionId: begun.sessionId,
          step,
          expiresAt: now + deps.limits.APPROVAL_EXPIRY_MS,
        });
      }
      return {
        summary: begun.prompt || `Follow the pairing step for ${connector.descriptor.displayName}.`,
        ...(step ? { signIn: step } : {}),
      };
    },

    async complete(connector, existingAccount): Promise<SessionStepOutcome> {
      const sessionAuth = requireSession(connector);
      prune(deps.nowMs());
      const key = keyOf(connector.descriptor.sourceId, existingAccount?.id);
      const pending = pendingByKey.get(key);
      if (!pending) return this.begin(connector, existingAccount);

      const ctx = buildContext(connector, pending.accountId);
      const completed = await sessionAuth.complete(ctx, { sessionId: pending.sessionId });
      if (completed.status === 'needs_owner') {
        return {
          summary:
            completed.message ?? `Waiting for pairing on ${connector.descriptor.displayName}.`,
          signIn: pending.step,
        };
      }
      if (completed.status === 'auth_expired') {
        pendingByKey.delete(key);
        return {
          summary: `Pairing expired for ${connector.descriptor.displayName}. Reconnect to try again.`,
        };
      }

      const validated = await sessionAuth.validate(ctx);
      if (validated.status !== 'ok') {
        if (validated.status === 'auth_expired') pendingByKey.delete(key);
        return validated.status === 'needs_owner'
          ? {
              summary: validated.message ?? `Waiting for pairing confirmation.`,
              signIn: pending.step,
            }
          : {
              summary: `Sign-in for ${connector.descriptor.displayName} expired. Reconnect to try again.`,
            };
      }

      pendingByKey.delete(key);
      await deps.store.upsertAccount({
        id: existingAccount?.id ?? pending.accountId,
        source: connector.descriptor.sourceId,
        part: existingAccount?.part ?? connector.descriptor.parts[0]?.partId ?? 'default',
        external_account_id:
          completed.external_account_id ??
          existingAccount?.external_account_id ??
          pending.accountId,
        display_name:
          completed.display_name ??
          existingAccount?.display_name ??
          connector.descriptor.displayName,
        status: 'active',
      });
      if (existingAccount) {
        await deps.store.updateAccountHealth(existingAccount.id, {
          status: 'active',
          consecutive_failures: 0,
          last_error: null,
        });
      }
      return {
        summary: `Connected ${connector.descriptor.displayName}.`,
        signIn: { kind: 'done' },
      };
    },

    async revoke(connector, accountId): Promise<void> {
      this.cancelForAccount(accountId);
      if (!connector.session) return;
      await connector.session.revoke(buildContext(connector, accountId)).catch(() => undefined);
    },

    cancelForAccount(accountId): void {
      for (const [key, entry] of pendingByKey) {
        if (entry.accountId === accountId || entry.existingAccountId === accountId) {
          pendingByKey.delete(key);
        }
      }
    },
  };
}
