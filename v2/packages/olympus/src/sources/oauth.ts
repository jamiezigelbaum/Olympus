// OAuth2 sign-in lifecycle, app registration storage, open/callback doors, and revocation
// (Lane L16, Amendments 21, 44, 46, 51). Delegates protocol exchange and revocation to memory-core's
// shared oauth seam; credentials live only in CredentialStore.

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  checkConnectorUrl,
  type Account,
  type CredentialMetadata,
  type CredentialRecord,
  type CredentialStore,
  type SourceAuthSpec,
  type SourceDescriptor,
} from '@olympus/memory-core';
import { beginOAuth2, completeOAuth2, revokeOAuth2 } from '@olympus/memory-core/connectors/oauth';
import {
  EngineApiError,
  type SignInCallbackInput,
  type SignInCallbackOutcome,
  type SignInOpenInput,
  type SignInOpenOutcome,
} from '../contracts.ts';
import type { SignInSecretRequest, SignInStep } from '../engine/api-types.ts';
import type { AccountLock, SourceOperationsDeps } from './types.ts';

export type OAuth2Spec = Extract<SourceAuthSpec, { readonly kind: 'oauth2' }>;

const appClientIdKey = (sourceId: string): string => `source.${sourceId}.oauth.client_id`;
const appClientSecretKey = (sourceId: string): string => `source.${sourceId}.oauth.client_secret`;
const targetKeyOf = (sourceId: string, accountId?: string): string =>
  accountId ? `acct:${accountId}` : `src:${sourceId}`;

const TOKEN_BYTES = 32; // number-ok: 256-bit random open-token and browser cookie entropy

interface PendingOAuthSignIn {
  readonly sourceId: string;
  readonly accountId?: string;
  readonly wasConnected: boolean;
  readonly openToken: string;
  readonly state: string;
  readonly authorizeUrl: string;
  readonly redirectUri: string;
  readonly codeVerifier?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly expiresAt: number;
  cookieValue: string | null;
  cancelled: boolean;
}

interface StagedWrite {
  readonly key: string;
  readonly secret: string;
  readonly metadata?: CredentialMetadata;
}

function equalSecrets(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export async function snapshotCredentials(
  store: CredentialStore,
  keys: Iterable<string>,
): Promise<Map<string, CredentialRecord | null>> {
  const snap = new Map<string, CredentialRecord | null>();
  for (const key of keys) {
    if (!snap.has(key)) snap.set(key, await store.get(key));
  }
  return snap;
}

export async function restoreCredentials(
  store: CredentialStore,
  previous: ReadonlyMap<string, CredentialRecord | null>,
  keys: Iterable<string>,
): Promise<void> {
  for (const key of new Set(keys)) {
    const prev = previous.get(key) ?? null;
    const curr = await store.get(key).catch(() => null);
    const same =
      prev === null
        ? curr === null
        : curr !== null &&
          curr.secret === prev.secret &&
          isDeepStrictEqual(curr.metadata, prev.metadata);
    if (same) continue;
    try {
      if (prev) await store.set(key, prev.secret, prev.metadata);
      else await store.delete(key);
    } catch {
      // Best-effort restore of remaining keys.
    }
  }
}

function createStagingCredentialStore(): {
  readonly store: CredentialStore;
  readonly writes: StagedWrite[];
} {
  const writes: StagedWrite[] = [];
  const store: CredentialStore = {
    get: async () => null,
    set: async (key, secret, metadata) => {
      writes.push({ key, secret, metadata });
    },
    delete: async () => false,
    listKeys: async () => [],
    withRefreshLock: (_accountId, fn) => fn(),
  };
  return { store, writes };
}

export function createOAuthCoordinator(
  deps: SourceOperationsDeps & {
    readonly getDescriptor: (sourceId: string) => SourceDescriptor | undefined;
    readonly withAccountLock: AccountLock;
  },
) {
  const pendingByOpenToken = new Map<string, PendingOAuthSignIn>();
  const pendingByState = new Map<string, PendingOAuthSignIn>();
  const inFlightByTarget = new Map<string, Set<PendingOAuthSignIn>>();

  const engineUrl = (routePath: string): URL => {
    const base = new URL(deps.dashboardBaseUrl);
    if (deps.host && deps.port !== undefined && base.port === String(deps.port)) {
      base.hostname = deps.host;
    }
    base.pathname = routePath.startsWith('/') ? routePath : `/${routePath}`;
    base.search = '';
    base.hash = '';
    return base;
  };

  const dropPending = (entry: PendingOAuthSignIn): void => {
    pendingByState.delete(entry.state);
    pendingByOpenToken.delete(entry.openToken);
  };

  const prune = (now: number): void => {
    for (const entry of pendingByState.values()) {
      if (now >= entry.expiresAt || entry.cancelled) dropPending(entry);
    }
  };

  const cancelTarget = (targetKey: string): void => {
    for (const entry of pendingByState.values()) {
      if (targetKeyOf(entry.sourceId, entry.accountId) === targetKey) {
        entry.cancelled = true;
        dropPending(entry);
      }
    }
    for (const entry of inFlightByTarget.get(targetKey) ?? []) entry.cancelled = true;
  };

  const trackInFlight = (entry: PendingOAuthSignIn): (() => void) => {
    const key = targetKeyOf(entry.sourceId, entry.accountId);
    const bucket = inFlightByTarget.get(key) ?? new Set<PendingOAuthSignIn>();
    inFlightByTarget.set(key, bucket);
    bucket.add(entry);
    return () => {
      bucket.delete(entry);
      if (bucket.size === 0) inFlightByTarget.delete(key);
    };
  };

  return {
    async begin(
      descriptor: SourceDescriptor,
      auth: OAuth2Spec,
      existingAccount?: Account,
    ): Promise<SignInStep> {
      const clientId =
        (await deps.credentialStore.get(appClientIdKey(descriptor.sourceId)))?.secret?.trim() ?? '';
      const clientSecret = (await deps.credentialStore.get(appClientSecretKey(descriptor.sourceId)))
        ?.secret;
      if (!clientId || (auth.clientAuth !== 'none' && !clientSecret)) {
        return { kind: 'owner_step', step: 'app_registration_at_terminal' };
      }
      if (!checkConnectorUrl(descriptor.http, auth.authUrl).ok) {
        throw new EngineApiError('bad_request', 'Source sign-in host is not declared.');
      }

      const now = deps.nowMs();
      prune(now);
      const redirectUri = engineUrl(deps.signInCallbackPath).toString();
      const begun = await beginOAuth2(auth, { redirectUri, clientId, limits: deps.limits });
      const openToken = randomBytes(TOKEN_BYTES).toString('base64url');
      cancelTarget(targetKeyOf(descriptor.sourceId, existingAccount?.id));

      const entry: PendingOAuthSignIn = {
        sourceId: descriptor.sourceId,
        accountId: existingAccount?.id,
        wasConnected: existingAccount ? existingAccount.status !== 'paused' : false,
        openToken,
        state: begun.state,
        authorizeUrl: begun.authorizeUrl,
        redirectUri,
        codeVerifier: begun.codeVerifier,
        clientId: begun.clientId || clientId,
        clientSecret: begun.clientSecret ?? clientSecret,
        expiresAt: now + deps.limits.APPROVAL_EXPIRY_MS,
        cookieValue: null,
        cancelled: false,
      };
      pendingByOpenToken.set(openToken, entry);
      pendingByState.set(entry.state, entry);

      const openUrl = engineUrl(deps.signInOpenPath);
      openUrl.searchParams.set('token', openToken);
      return { kind: 'open_address', address: openUrl.toString() };
    },

    async openSignIn(input: SignInOpenInput): Promise<SignInOpenOutcome> {
      prune(deps.nowMs());
      const entry = typeof input.token === 'string' ? pendingByOpenToken.get(input.token) : null;
      if (!entry) return { kind: 'refused' };
      pendingByOpenToken.delete(input.token);
      const cookieValue = randomBytes(TOKEN_BYTES).toString('base64url');
      entry.cookieValue = cookieValue;
      return {
        kind: 'redirect',
        location: entry.authorizeUrl,
        cookie_value: cookieValue,
        expires_at: entry.expiresAt,
      };
    },

    async completeCallback(input: SignInCallbackInput): Promise<SignInCallbackOutcome> {
      prune(deps.nowMs());
      const entry = typeof input.state === 'string' ? pendingByState.get(input.state) : null;
      if (!entry) return 'refused';
      if (
        typeof input.cookie !== 'string' ||
        !input.cookie ||
        !entry.cookieValue ||
        !equalSecrets(input.cookie, entry.cookieValue)
      ) {
        return 'refused';
      }

      dropPending(entry);
      if (input.error !== undefined || !input.code) return 'refused';

      const descriptor = deps.getDescriptor(entry.sourceId);
      if (!descriptor || descriptor.auth.kind !== 'oauth2') return 'refused';
      if (!checkConnectorUrl(descriptor.http, descriptor.auth.tokenUrl).ok) return 'refused';

      const loadTarget = async (): Promise<Account | null | 'missing'> => {
        if (!entry.accountId) return null;
        const acct = await deps.store.getAccount(entry.accountId);
        return acct && acct.source === entry.sourceId ? acct : 'missing';
      };
      if ((await loadTarget()) === 'missing') return 'refused';

      const accountId = entry.accountId ?? `acct_${randomUUID()}`;
      const staging = createStagingCredentialStore();
      const untrack = trackInFlight(entry);
      try {
        await completeOAuth2(descriptor.auth, staging.store, accountId, {
          code: input.code,
          redirectUri: entry.redirectUri,
          codeVerifier: entry.codeVerifier,
          clientId: entry.clientId,
          clientSecret: entry.clientSecret,
          provenance: 'byo',
          limits: deps.limits,
          nowMs: deps.nowMs,
        });
      } catch {
        return 'refused';
      } finally {
        untrack();
      }
      if (staging.writes.length === 0) return 'refused';

      return deps.withAccountLock(accountId, async () => {
        if (entry.cancelled || deps.nowMs() >= entry.expiresAt) return 'refused';
        const current = await loadTarget();
        if (current === 'missing') return 'refused';
        if (entry.wasConnected && current?.status === 'paused') return 'refused';

        return deps.credentialStore.withRefreshLock(accountId, async () => {
          const keys = staging.writes.map((w) => w.key);
          const previous = await snapshotCredentials(deps.credentialStore, keys);
          try {
            for (const write of staging.writes) {
              await deps.credentialStore.set(write.key, write.secret, write.metadata);
            }
            if (current) {
              await deps.store.updateAccountHealth(current.id, {
                status: 'active',
                consecutive_failures: 0,
                last_error: null,
                next_attempt_at: null,
              });
            } else {
              await deps.store.upsertAccount({
                id: accountId,
                source: entry.sourceId,
                part: descriptor.parts[0]?.partId ?? 'default',
                external_account_id: accountId,
                display_name: descriptor.displayName,
                status: 'active',
              });
            }
            return 'done';
          } catch {
            await restoreCredentials(deps.credentialStore, previous, keys);
            return 'refused';
          }
        });
      });
    },

    async storeSecret(request: SignInSecretRequest): Promise<void> {
      if (request.kind !== 'oauth_app') {
        throw new EngineApiError('bad_request', 'Unsupported sign-in secret kind.');
      }
      const source = typeof request.source === 'string' ? request.source.trim() : '';
      const clientId = typeof request.client_id === 'string' ? request.client_id.trim() : '';
      const clientSecret =
        typeof request.client_secret === 'string' ? request.client_secret.trim() : '';
      if (!source || !clientId) {
        throw new EngineApiError('bad_request', 'Source and client identifier are required.');
      }
      const descriptor = deps.getDescriptor(source);
      if (!descriptor) throw new EngineApiError('not_found', 'Unknown source.');
      if (descriptor.auth.kind !== 'oauth2') {
        throw new EngineApiError('bad_request', 'Source does not use OAuth app registration.');
      }
      if (descriptor.auth.clientAuth !== 'none' && !clientSecret) {
        throw new EngineApiError('bad_request', 'Client secret is required for this source.');
      }
      await deps.credentialStore.set(appClientIdKey(source), clientId, { client_id: clientId });
      if (clientSecret) {
        await deps.credentialStore.set(appClientSecretKey(source), clientSecret, {
          client_id: clientId,
        });
      } else {
        await deps.credentialStore.delete(appClientSecretKey(source));
      }
    },

    async revoke(descriptor: SourceDescriptor, auth: OAuth2Spec, accountId: string): Promise<void> {
      const effectiveAuth: OAuth2Spec =
        auth.revocationUrl && !checkConnectorUrl(descriptor.http, auth.revocationUrl).ok
          ? { ...auth, revocationUrl: undefined }
          : auth;
      await revokeOAuth2(effectiveAuth, deps.credentialStore, accountId, deps.limits).catch(
        () => undefined,
      );
    },

    cancelForAccount(accountId: string): void {
      cancelTarget(targetKeyOf('', accountId));
    },
  };
}
