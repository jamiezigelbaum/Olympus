// OAuth2 sign-in lifecycle, app registration storage, open/callback doors, and revocation
// (Lane L16, Amendments 21, 44, 46). Delegates protocol exchange and revocation to memory-core's
// shared oauth seam; credentials live only in CredentialStore.

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  checkConnectorUrl,
  type Account,
  type CredentialMetadata,
  type CredentialStore,
  type Limits,
  type SourceAuthSpec,
  type SourceDescriptor,
  type Store,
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
import type { AccountLock } from './types.ts';

export type OAuth2Spec = Extract<SourceAuthSpec, { readonly kind: 'oauth2' }>;

const appClientIdKey = (sourceId: string): string => `source.${sourceId}.oauth.client_id`;
const appClientSecretKey = (sourceId: string): string => `source.${sourceId}.oauth.client_secret`;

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

function buildEngineUrl(baseUrl: string, routePath: string, host?: string, port?: number): URL {
  const base = new URL(baseUrl);
  if (host && port !== undefined && base.port === String(port)) {
    base.hostname = host;
  }
  base.pathname = routePath.startsWith('/') ? routePath : `/${routePath}`;
  base.search = '';
  base.hash = '';
  return base;
}

function equalSecrets(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function createStagingCredentialStore(): {
  readonly store: CredentialStore;
  readonly writes: StagedWrite[];
} {
  const writes: StagedWrite[] = [];
  const store: CredentialStore = {
    async get() {
      return null;
    },
    async set(key, secret, metadata) {
      writes.push({ key, secret, metadata });
    },
    async delete() {
      return false;
    },
    async listKeys() {
      return [];
    },
    withRefreshLock(_accountId, fn) {
      return fn();
    },
  };
  return { store, writes };
}

export interface OAuthCoordinator {
  begin(
    descriptor: SourceDescriptor,
    auth: OAuth2Spec,
    existingAccount?: Account,
    expiresAt?: number,
  ): Promise<SignInStep>;
  openSignIn(input: SignInOpenInput): Promise<SignInOpenOutcome>;
  completeCallback(input: SignInCallbackInput): Promise<SignInCallbackOutcome>;
  storeSecret(request: SignInSecretRequest): Promise<void>;
  revoke(descriptor: SourceDescriptor, auth: OAuth2Spec, accountId: string): Promise<void>;
  cancelForAccount(accountId: string): void;
}

export function createOAuthCoordinator(deps: {
  readonly store: Store;
  readonly credentialStore: CredentialStore;
  readonly limits: Limits;
  readonly getDescriptor: (sourceId: string) => SourceDescriptor | undefined;
  readonly dashboardBaseUrl: string;
  readonly host?: string;
  readonly port?: number;
  readonly signInCallbackPath: string;
  readonly signInOpenPath: string;
  readonly nowMs: () => number;
  readonly withAccountLock: AccountLock;
}): OAuthCoordinator {
  const pendingByOpenToken = new Map<string, PendingOAuthSignIn>();
  const pendingByState = new Map<string, PendingOAuthSignIn>();
  const inFlightByAccount = new Map<string, Set<PendingOAuthSignIn>>();

  const dropPending = (entry: PendingOAuthSignIn): void => {
    pendingByState.delete(entry.state);
    pendingByOpenToken.delete(entry.openToken);
  };

  const prune = (now: number): void => {
    for (const entry of pendingByState.values()) {
      if (now >= entry.expiresAt || entry.cancelled) dropPending(entry);
    }
  };

  const trackInFlight = (entry: PendingOAuthSignIn): (() => void) => {
    if (!entry.accountId) return () => undefined;
    let bucket = inFlightByAccount.get(entry.accountId);
    if (!bucket) {
      bucket = new Set();
      inFlightByAccount.set(entry.accountId, bucket);
    }
    bucket.add(entry);
    return () => {
      bucket?.delete(entry);
      if (bucket?.size === 0) inFlightByAccount.delete(entry.accountId!);
    };
  };

  return {
    async begin(descriptor, auth, existingAccount, approvalExpiresAt): Promise<SignInStep> {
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
      const redirectUri = buildEngineUrl(
        deps.dashboardBaseUrl,
        deps.signInCallbackPath,
        deps.host,
        deps.port,
      ).toString();
      const begun = await beginOAuth2(auth, { redirectUri, clientId, limits: deps.limits });
      const openToken = randomBytes(TOKEN_BYTES).toString('base64url');
      const expiresAt = approvalExpiresAt ?? now + deps.limits.APPROVAL_EXPIRY_MS;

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
        expiresAt,
        cookieValue: null,
        cancelled: false,
      };
      pendingByOpenToken.set(openToken, entry);
      pendingByState.set(entry.state, entry);

      const openUrl = buildEngineUrl(
        deps.dashboardBaseUrl,
        deps.signInOpenPath,
        deps.host,
        deps.port,
      );
      openUrl.searchParams.set('token', openToken);
      return { kind: 'open_address', address: openUrl.toString() };
    },

    async openSignIn(input): Promise<SignInOpenOutcome> {
      const now = deps.nowMs();
      prune(now);
      if (typeof input.token !== 'string' || !input.token) return { kind: 'refused' };
      const entry = pendingByOpenToken.get(input.token);
      if (!entry) return { kind: 'refused' };
      pendingByOpenToken.delete(input.token);

      if (entry.cancelled || now >= entry.expiresAt) {
        pendingByState.delete(entry.state);
        return { kind: 'refused' };
      }
      const cookieValue = randomBytes(TOKEN_BYTES).toString('base64url');
      entry.cookieValue = cookieValue;
      return {
        kind: 'redirect',
        location: entry.authorizeUrl,
        cookie_value: cookieValue,
        expires_at: entry.expiresAt,
      };
    },

    async completeCallback(input): Promise<SignInCallbackOutcome> {
      const now = deps.nowMs();
      prune(now);
      if (typeof input.state !== 'string' || !input.state) return 'refused';
      const entry = pendingByState.get(input.state);
      if (!entry) return 'refused';
      if (entry.cancelled || now >= entry.expiresAt) {
        dropPending(entry);
        return 'refused';
      }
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

      const existing = entry.accountId ? await deps.store.getAccount(entry.accountId) : null;
      if (entry.accountId && (!existing || existing.source !== entry.sourceId)) return 'refused';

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
        const current = entry.accountId ? await deps.store.getAccount(entry.accountId) : null;
        if (entry.accountId && (!current || current.source !== entry.sourceId)) return 'refused';
        if (entry.wasConnected && current?.status === 'paused') return 'refused';

        await deps.credentialStore.withRefreshLock(accountId, async () => {
          for (const write of staging.writes) {
            await deps.credentialStore.set(write.key, write.secret, write.metadata);
          }
        });
        try {
          if (current) {
            await deps.store.updateAccountHealth(current.id, {
              status: 'active',
              consecutive_failures: 0,
              last_error: null,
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
        } catch {
          await Promise.all(staging.writes.map((w) => deps.credentialStore.delete(w.key)));
          return 'refused';
        }
        return 'done';
      });
    },

    async storeSecret(request): Promise<void> {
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

    async revoke(descriptor, auth, accountId): Promise<void> {
      const effectiveAuth: OAuth2Spec =
        auth.revocationUrl && !checkConnectorUrl(descriptor.http, auth.revocationUrl).ok
          ? { ...auth, revocationUrl: undefined }
          : auth;
      await revokeOAuth2(effectiveAuth, deps.credentialStore, accountId, deps.limits).catch(
        () => undefined,
      );
    },

    cancelForAccount(accountId): void {
      for (const entry of pendingByState.values()) {
        if (entry.accountId === accountId) {
          entry.cancelled = true;
          dropPending(entry);
        }
      }
      const active = inFlightByAccount.get(accountId);
      if (active) {
        for (const entry of active) entry.cancelled = true;
      }
    },
  };
}
