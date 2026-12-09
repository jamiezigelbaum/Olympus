// OAuth2 sign-in lifecycle, app registration storage, callback completion, and revocation
// (Lane L16, Amendments 21, 44). Credentials live only in CredentialStore; requests go only
// to hosts declared by the source descriptor with redirects disabled.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  checkConnectorUrl,
  type CredentialMetadata,
  type CredentialStore,
  type Limits,
  type SourceAuthSpec,
  type SourceDescriptor,
  type Store,
} from '@olympus/memory-core';
import {
  EngineApiError,
  type SignInCallbackInput,
  type SignInCallbackOutcome,
} from '../contracts.ts';
import type { SignInSecretRequest, SignInStep } from '../engine/api-types.ts';

export type OAuth2Spec = Extract<SourceAuthSpec, { readonly kind: 'oauth2' }>;

export const oauthAccessKey = (accountId: string): string => `${accountId}.oauth.access_token`;
export const oauthRefreshKey = (accountId: string): string => `${accountId}.oauth.refresh_token`;
export const oauthClientSecretKey = (accountId: string): string =>
  `${accountId}.oauth.client_secret`;

const appClientIdKey = (sourceId: string): string => `source.${sourceId}.oauth.client_id`;
const appClientSecretKey = (sourceId: string): string => `source.${sourceId}.oauth.client_secret`;

const PKCE_BYTES = 32; // number-ok: RFC 7636 PKCE verifier entropy (32 octets)
const STATE_BYTES = 16; // number-ok: RFC 6749 OAuth2 CSRF state nonce (16 octets)

interface PendingOAuthSignIn {
  readonly sourceId: string;
  readonly accountId?: string;
  readonly redirectUri: string;
  readonly codeVerifier?: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly expiresAt: number;
}

interface TokenPayload {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
}

function parseDeclaredUrl(descriptor: SourceDescriptor, rawUrl: string): string | null {
  try {
    const normalized = new URL(rawUrl).toString();
    return checkConnectorUrl(descriptor.http, normalized).ok ? normalized : null;
  } catch {
    return null;
  }
}

function buildRedirectUri(dashboardBaseUrl: string, callbackPath: string): string {
  const base = dashboardBaseUrl.replace(/\/+$/, '');
  const path = callbackPath.startsWith('/') ? callbackPath : `/${callbackPath}`;
  return new URL(`${base}${path}`).toString();
}

async function exchangeCode(
  descriptor: SourceDescriptor,
  auth: OAuth2Spec,
  pending: PendingOAuthSignIn,
  code: string,
  limits: Limits,
): Promise<TokenPayload | null> {
  const tokenUrl = parseDeclaredUrl(descriptor, auth.tokenUrl);
  if (!tokenUrl) return null;

  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: pending.redirectUri,
    ...(pending.codeVerifier ? { code_verifier: pending.codeVerifier } : {}),
  });
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (pending.clientId && auth.clientAuth !== 'header') params.set('client_id', pending.clientId);
  if (auth.clientAuth === 'header' && pending.clientId) {
    const creds = `${pending.clientId}:${pending.clientSecret ?? ''}`;
    headers.authorization = `Basic ${Buffer.from(creds).toString('base64')}`;
  } else if (auth.clientAuth === 'body' && pending.clientSecret) {
    params.set('client_secret', pending.clientSecret);
  }

  try {
    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers,
      body: params.toString(),
      redirect: 'manual',
      signal: AbortSignal.timeout(limits.CONNECTOR_HTTP_STALL_MS),
    });
    return res.ok ? ((await res.json()) as TokenPayload) : null;
  } catch {
    return null;
  }
}

async function persistTokens(
  store: CredentialStore,
  accountId: string,
  payload: TokenPayload,
  pending: PendingOAuthSignIn,
  nowMs: number,
): Promise<boolean> {
  if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) return false;
  const meta: CredentialMetadata = {
    account_id: accountId,
    client_id: pending.clientId,
    provenance: 'byo',
  };
  await store.withRefreshLock(accountId, async () => {
    if (pending.clientSecret) {
      await store.set(oauthClientSecretKey(accountId), pending.clientSecret, meta);
    }
    if (typeof payload.refresh_token === 'string' && payload.refresh_token.length > 0) {
      await store.set(oauthRefreshKey(accountId), payload.refresh_token, meta);
    }
    const expiresAt =
      typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
        ? nowMs + payload.expires_in * 1_000
        : undefined;
    await store.set(oauthAccessKey(accountId), payload.access_token!, {
      ...meta,
      ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
    });
  });
  return true;
}

export interface OAuthCoordinator {
  begin(descriptor: SourceDescriptor, auth: OAuth2Spec, accountId?: string): Promise<SignInStep>;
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
  readonly signInCallbackPath: string;
  readonly nowMs: () => number;
}): OAuthCoordinator {
  const pendingByState = new Map<string, PendingOAuthSignIn>();
  const prune = (now: number): void => {
    for (const [st, entry] of pendingByState) {
      if (now >= entry.expiresAt) pendingByState.delete(st);
    }
  };

  return {
    async begin(descriptor, auth, accountId): Promise<SignInStep> {
      const clientId =
        (await deps.credentialStore.get(appClientIdKey(descriptor.sourceId)))?.secret?.trim() ?? '';
      const clientSecret = (await deps.credentialStore.get(appClientSecretKey(descriptor.sourceId)))
        ?.secret;
      if (!clientId || (auth.clientAuth !== 'none' && !clientSecret)) {
        return { kind: 'owner_step', step: 'app_registration_at_terminal' };
      }

      const now = deps.nowMs();
      prune(now);
      const redirectUri = buildRedirectUri(deps.dashboardBaseUrl, deps.signInCallbackPath);
      const state = randomBytes(STATE_BYTES).toString('base64url');
      const authorize = new URL(auth.authUrl);
      const qp = authorize.searchParams;
      qp.set('response_type', 'code');
      qp.set('client_id', clientId);
      qp.set('redirect_uri', redirectUri);
      if (auth.scopes.length > 0) qp.set('scope', auth.scopes.join(' '));
      qp.set('state', state);

      let codeVerifier: string | undefined;
      if (auth.pkce) {
        codeVerifier = randomBytes(PKCE_BYTES).toString('base64url');
        qp.set('code_challenge', createHash('sha256').update(codeVerifier).digest('base64url'));
        qp.set('code_challenge_method', 'S256');
      }
      for (const [k, v] of Object.entries(auth.extraAuthParams ?? {})) qp.set(k, v);

      pendingByState.set(state, {
        sourceId: descriptor.sourceId,
        accountId,
        redirectUri,
        codeVerifier,
        clientId,
        clientSecret,
        expiresAt: now + deps.limits.APPROVAL_EXPIRY_MS,
      });
      return { kind: 'open_address', address: authorize.toString() };
    },

    async completeCallback(input): Promise<SignInCallbackOutcome> {
      const now = deps.nowMs();
      prune(now);
      if (typeof input.state !== 'string' || !input.state) return 'refused';
      const entry = pendingByState.get(input.state);
      if (!entry) return 'refused';
      pendingByState.delete(input.state);

      if (now >= entry.expiresAt || input.error !== undefined || !input.code) return 'refused';
      const descriptor = deps.getDescriptor(entry.sourceId);
      if (!descriptor || descriptor.auth.kind !== 'oauth2') return 'refused';

      const existing = entry.accountId ? await deps.store.getAccount(entry.accountId) : null;
      if (entry.accountId && (!existing || existing.source !== entry.sourceId)) return 'refused';

      const payload = await exchangeCode(
        descriptor,
        descriptor.auth,
        entry,
        input.code,
        deps.limits,
      );
      if (!payload || !payload.access_token) return 'refused';

      const accountId = entry.accountId ?? `acct_${randomUUID()}`;
      if (!(await persistTokens(deps.credentialStore, accountId, payload, entry, deps.nowMs()))) {
        return 'refused';
      }

      try {
        if (existing) {
          await deps.store.updateAccountHealth(existing.id, {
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
        await Promise.all([
          deps.credentialStore.delete(oauthAccessKey(accountId)),
          deps.credentialStore.delete(oauthRefreshKey(accountId)),
          deps.credentialStore.delete(oauthClientSecretKey(accountId)),
        ]);
        return 'refused';
      }
      return 'done';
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
      await deps.credentialStore.withRefreshLock(accountId, async () => {
        const token =
          (await deps.credentialStore.get(oauthRefreshKey(accountId))) ??
          (await deps.credentialStore.get(oauthAccessKey(accountId)));
        const revokeUrl =
          auth.revocationUrl && token ? parseDeclaredUrl(descriptor, auth.revocationUrl) : null;
        if (!revokeUrl || !token) return;
        await fetch(revokeUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: token.secret }).toString(),
          redirect: 'manual',
          signal: AbortSignal.timeout(deps.limits.CONNECTOR_HTTP_STALL_MS),
        }).catch(() => undefined);
      });
    },

    cancelForAccount(accountId): void {
      for (const [st, entry] of pendingByState) {
        if (entry.accountId === accountId) pendingByState.delete(st);
      }
    },
  };
}
