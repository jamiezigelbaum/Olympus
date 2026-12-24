// Declarative OAuth2 (PKCE, DCR, single-flight refresh) and custom session store
// (Plan 9, R12, freeze review B). Credentials never leave CredentialStore to connectors.

import { createHash, randomBytes } from 'node:crypto';
import {
  checkConnectorUrl,
  type CustomSessionStore,
  type SourceAuthSpec,
} from '../contracts/connector.ts';
import type { CredentialMetadata, CredentialStore } from '../contracts/credential-store.ts';
import type { Limits } from '../limits.ts';

export type OAuth2Spec = Extract<SourceAuthSpec, { readonly kind: 'oauth2' }>;

export const oauthAccessKey = (id: string): string => `${id}.oauth.access_token`;
export const oauthRefreshKey = (id: string): string => `${id}.oauth.refresh_token`;
export const oauthClientSecretKey = (id: string): string => `${id}.oauth.client_secret`;
export const apiKeyCredentialKey = (id: string): string => `${id}.api_key`;

/**
 * Resolves the credential-owning account ID for a connector account.
 * Secondary parts of a multi-part OAuth source point `config_json.credential_account_id`
 * at their primary account so all parts share one token pair and one refresh lock.
 */
export function resolveCredentialAccountId(account: {
  readonly id: string;
  readonly config_json: string;
}): string {
  try {
    const parsed = JSON.parse(account.config_json) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const ref = (parsed as Record<string, unknown>).credential_account_id;
      if (typeof ref === 'string' && ref.trim().length > 0) return ref.trim();
    }
  } catch {
    // Ignore malformed config_json; default to own account id.
  }
  return account.id;
}

const PKCE_BYTES = 32; // number-ok: RFC 7636 PKCE verifier entropy (32 octets)
const STATE_BYTES = 16; // number-ok: RFC 6749 OAuth2 CSRF state nonce (16 octets)

interface TokenPayload {
  readonly access_token?: string;
  readonly refresh_token?: string;
  readonly expires_in?: number;
}

export function createCustomSessionStore(
  store: CredentialStore,
  accountId: string,
): CustomSessionStore {
  const prefix = `${accountId}.session.`;
  return Object.freeze<CustomSessionStore>({
    get: async (key) => (await store.get(`${prefix}${key}`))?.secret ?? null,
    set: async (key, val) => {
      await store.set(`${prefix}${key}`, val, { account_id: accountId });
    },
    delete: async (key) => store.delete(`${prefix}${key}`),
    keys: async () => (await store.listKeys(prefix)).map((k) => k.slice(prefix.length)),
  });
}

async function sendOAuthRequest(
  rawUrl: string,
  init: {
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly stallMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<Response> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('OAuth endpoint URL is invalid');
  }
  const checked = checkConnectorUrl(
    parsed.origin !== 'null' ? { signed: [parsed.origin] } : undefined,
    rawUrl,
  );
  if (!checked.ok) {
    throw new Error(`OAuth endpoint refused: ${checked.reason}`);
  }
  const timeout = AbortSignal.timeout(init.stallMs);
  const res = await fetch(parsed.href, {
    method: 'POST',
    headers: init.headers,
    body: init.body,
    redirect: 'manual',
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    throw new Error(`OAuth endpoint redirected (${res.status})`);
  }
  return res;
}

export interface BeginOAuth2Options {
  readonly redirectUri: string;
  readonly clientId?: string;
  readonly state?: string;
  readonly registrationUrl?: string;
  readonly limits: Limits;
}

export async function beginOAuth2(auth: OAuth2Spec, opts: BeginOAuth2Options) {
  let clientId = opts.clientId ?? '';
  let clientSecret: string | undefined;
  const registrationUrl = opts.registrationUrl ?? auth.registrationUrl;
  if (auth.dcr && !clientId && registrationUrl) {
    const res = await sendOAuthRequest(registrationUrl, {
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'Olympus',
        redirect_uris: [opts.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method:
          auth.clientAuth === 'none'
            ? 'none'
            : auth.clientAuth === 'header'
              ? 'client_secret_basic'
              : 'client_secret_post',
        ...(auth.scopes.length > 0 ? { scope: auth.scopes.join(' ') } : {}),
      }),
      stallMs: opts.limits.CONNECTOR_HTTP_STALL_MS,
    });
    if (!res.ok) throw new Error(`OAuth DCR failed (${res.status})`);
    const data = (await res.json()) as { client_id?: string; client_secret?: string };
    if (!data.client_id) throw new Error('OAuth DCR returned no client_id');
    clientId = data.client_id;
    clientSecret = data.client_secret;
  }

  const state = opts.state ?? randomBytes(STATE_BYTES).toString('base64url');
  const url = new URL(auth.authUrl);
  const qp = url.searchParams;
  qp.set('response_type', 'code');
  if (clientId) qp.set('client_id', clientId);
  qp.set('redirect_uri', opts.redirectUri);
  if (auth.scopes.length > 0) qp.set('scope', auth.scopes.join(' '));
  if (auth.resource) qp.set('resource', auth.resource);
  qp.set('state', state);
  let codeVerifier: string | undefined;
  if (auth.pkce) {
    codeVerifier = randomBytes(PKCE_BYTES).toString('base64url');
    qp.set('code_challenge', createHash('sha256').update(codeVerifier).digest('base64url'));
    qp.set('code_challenge_method', 'S256');
  }
  for (const [k, v] of Object.entries(auth.extraAuthParams ?? {})) qp.set(k, v);
  return { authorizeUrl: url.toString(), state, codeVerifier, clientId, clientSecret };
}

type TokenExchangeResult =
  | { readonly kind: 'ok'; readonly payload: TokenPayload }
  | { readonly kind: 'auth_expired' }
  | {
      readonly kind: 'transient';
      readonly status: number | null;
      readonly retryAfterMs?: number;
      readonly message: string;
    };

const PERMANENT_OAUTH_ERRORS = new Set([
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'access_denied',
]);

async function exchangeToken(
  auth: OAuth2Spec,
  params: URLSearchParams,
  opts: {
    readonly clientId?: string;
    readonly clientSecret?: string;
    readonly stallMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<TokenExchangeResult> {
  const headers: Record<string, string> = {
    'content-type': 'application/x-www-form-urlencoded',
    accept: 'application/json',
  };
  if (opts.clientId && auth.clientAuth !== 'header') params.set('client_id', opts.clientId);
  if (auth.clientAuth === 'header' && opts.clientId) {
    headers.authorization = `Basic ${Buffer.from(`${opts.clientId}:${opts.clientSecret ?? ''}`).toString('base64')}`;
  } else if (auth.clientAuth === 'body' && opts.clientSecret) {
    params.set('client_secret', opts.clientSecret);
  }
  let res: Response;
  try {
    res = await sendOAuthRequest(auth.tokenUrl, {
      headers,
      body: params.toString(),
      stallMs: opts.stallMs,
      signal: opts.signal,
    });
  } catch (err) {
    return {
      kind: 'transient',
      status: null,
      message: err instanceof Error ? err.message : 'OAuth token network error',
    };
  }
  if (res.ok) {
    try {
      return { kind: 'ok', payload: (await res.json()) as TokenPayload };
    } catch {
      return { kind: 'transient', status: res.status, message: 'Invalid OAuth token response' };
    }
  }
  let errCode = '';
  try {
    const body = (await res.text()).slice(0, 2_048); // number-ok: bounded OAuth error body probe
    const parsed = JSON.parse(body) as { error?: unknown } | null;
    if (typeof parsed?.error === 'string') errCode = parsed.error.trim().toLowerCase();
  } catch {
    // Ignore non-JSON error body.
  }
  if (res.status === 429) {
    const ra = res.headers.get('retry-after');
    const sec = ra && /^\d+$/.test(ra.trim()) ? Number(ra.trim()) * 1_000 : undefined;
    return {
      kind: 'transient',
      status: 429,
      ...(sec !== undefined ? { retryAfterMs: sec } : {}),
      message: 'OAuth token rate limited',
    };
  }
  if (res.status >= 500) {
    return {
      kind: 'transient',
      status: res.status,
      message: `OAuth token server error (${res.status})`,
    };
  }
  if (res.status === 401 || PERMANENT_OAUTH_ERRORS.has(errCode)) {
    return { kind: 'auth_expired' };
  }
  return {
    kind: 'transient',
    status: res.status,
    message: `OAuth token refresh rejected (${res.status})`,
  };
}

async function persistTokens(
  store: CredentialStore,
  accountId: string,
  payload: TokenPayload,
  nowMs: number,
  meta: CredentialMetadata,
): Promise<string> {
  if (!payload.access_token) throw new Error('OAuth response missing access_token');
  const fullMeta: CredentialMetadata = { ...meta, account_id: accountId };
  // Persist rotated refresh token before the new access token is exposed (R12).
  if (payload.refresh_token) {
    await store.set(oauthRefreshKey(accountId), payload.refresh_token, fullMeta);
  }
  const expiresAt =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in)
      ? nowMs + payload.expires_in * 1_000
      : undefined;
  await store.set(oauthAccessKey(accountId), payload.access_token, {
    ...fullMeta,
    ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
  });
  return payload.access_token;
}

export interface CompleteOAuth2Input {
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier?: string;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly provenance?: 'publisher' | 'byo';
  readonly limits: Limits;
  readonly nowMs?: () => number;
}

export async function completeOAuth2(
  auth: OAuth2Spec,
  store: CredentialStore,
  accountId: string,
  input: CompleteOAuth2Input,
): Promise<void> {
  await store.withRefreshLock(accountId, async () => {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      ...(input.codeVerifier ? { code_verifier: input.codeVerifier } : {}),
      ...(auth.resource ? { resource: auth.resource } : {}),
    });
    const exchanged = await exchangeToken(auth, params, {
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      stallMs: input.limits.CONNECTOR_HTTP_STALL_MS,
    });
    if (exchanged.kind !== 'ok') throw new Error('OAuth code exchange failed');
    const payload = exchanged.payload;
    const meta: CredentialMetadata = {
      account_id: accountId,
      client_id: input.clientId,
      provenance: input.provenance,
    };
    if (input.clientSecret) {
      await store.set(oauthClientSecretKey(accountId), input.clientSecret, meta);
    } else {
      await store.delete(oauthClientSecretKey(accountId));
    }
    if (!payload.refresh_token) {
      await store.delete(oauthRefreshKey(accountId));
    }
    await persistTokens(store, accountId, payload, (input.nowMs ?? Date.now)(), meta);
  });
}

export type OAuth2RefreshResult =
  | { readonly kind: 'ok'; readonly token: string }
  | { readonly kind: 'auth_expired' }
  | {
      readonly kind: 'transient';
      readonly status: number | null;
      readonly retryAfterMs?: number;
      readonly message: string;
    };

export async function refreshOAuth2TokenDetailed(
  auth: OAuth2Spec,
  store: CredentialStore,
  accountId: string,
  opts: {
    readonly limits: Limits;
    readonly nowMs: () => number;
    readonly failedToken?: string;
    readonly signal?: AbortSignal;
  },
): Promise<OAuth2RefreshResult> {
  return store.withRefreshLock(accountId, async () => {
    const cur = await store.get(oauthAccessKey(accountId));
    if (
      cur &&
      cur.secret !== opts.failedToken &&
      (cur.metadata?.expires_at === undefined || cur.metadata.expires_at > opts.nowMs())
    ) {
      return { kind: 'ok', token: cur.secret };
    }
    const refresh = await store.get(oauthRefreshKey(accountId));
    if (!refresh) return { kind: 'auth_expired' };
    const secretRec =
      auth.clientAuth === 'none' ? null : await store.get(oauthClientSecretKey(accountId));
    const clientId = refresh.metadata?.client_id ?? cur?.metadata?.client_id;
    const exchanged = await exchangeToken(
      auth,
      new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refresh.secret,
        ...(auth.resource ? { resource: auth.resource } : {}),
      }),
      {
        clientId,
        clientSecret: secretRec?.secret,
        stallMs: opts.limits.CONNECTOR_HTTP_STALL_MS,
        signal: opts.signal,
      },
    );
    if (exchanged.kind !== 'ok') return exchanged;
    if (!exchanged.payload.access_token) return { kind: 'auth_expired' };
    const token = await persistTokens(store, accountId, exchanged.payload, opts.nowMs(), {
      client_id: clientId,
      provenance: refresh.metadata?.provenance ?? cur?.metadata?.provenance,
    });
    return { kind: 'ok', token };
  });
}

export async function refreshOAuth2Token(
  auth: OAuth2Spec,
  store: CredentialStore,
  accountId: string,
  opts: {
    readonly limits: Limits;
    readonly nowMs: () => number;
    readonly failedToken?: string;
    readonly signal?: AbortSignal;
  },
): Promise<string | null> {
  const res = await refreshOAuth2TokenDetailed(auth, store, accountId, opts);
  return res.kind === 'ok' ? res.token : null;
}

export type OAuth2RevocationResult = 'confirmed' | 'not_confirmed';

export async function revokeOAuth2(
  auth: OAuth2Spec,
  store: CredentialStore,
  accountId: string,
  limits: Limits,
): Promise<OAuth2RevocationResult> {
  let result: OAuth2RevocationResult = 'not_confirmed';
  try {
    await store.withRefreshLock(accountId, async () => {
      const token =
        (await store.get(oauthRefreshKey(accountId))) ??
        (await store.get(oauthAccessKey(accountId)));
      if (auth.revocationUrl && token) {
        const res = await sendOAuthRequest(auth.revocationUrl, {
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: token.secret }).toString(),
          stallMs: limits.CONNECTOR_HTTP_STALL_MS,
        });
        const confirmed = res.ok;
        await res.body?.cancel();
        if (confirmed) result = 'confirmed';
      }
    });
  } catch {
    result = 'not_confirmed';
  }
  await Promise.all([
    store.delete(oauthAccessKey(accountId)),
    store.delete(oauthRefreshKey(accountId)),
    store.delete(oauthClientSecretKey(accountId)),
  ]);
  return result;
}
