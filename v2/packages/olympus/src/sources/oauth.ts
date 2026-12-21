// OAuth2 sign-in protocol adapter, app registration storage, open/callback doors, and revocation
// (Lane L16, Amendments 21, 44, 46, 51, 57). Delegates lifecycle state, end, and commit to SignInLifecycle.

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  checkConnectorUrl,
  type CredentialStore,
  type SourceAuthSpec,
  type SourceDescriptor,
} from '@olympus/memory-core';
import {
  beginOAuth2,
  completeOAuth2,
  revokeOAuth2,
  type OAuth2RevocationResult,
} from '@olympus/memory-core/connectors/oauth';
import {
  EngineApiError,
  type SignInCallbackInput,
  type SignInCallbackOutcome,
  type SignInOpenInput,
  type SignInOpenOutcome,
} from '../contracts.ts';
import type { SignInSecretRequest, SignInStep } from '../engine/api-types.ts';
import type { SourceOperationsDeps } from './executor.ts';
import {
  activateAccount,
  applyCredentialWrites,
  snapshotCredentials,
  type SignInLifecycle,
  type SignInPayload,
  type SignInRecord,
  type StagedWrite,
} from './sign-in.ts';

export type OAuth2Spec = Extract<SourceAuthSpec, { readonly kind: 'oauth2' }>;
type OAuthPayload = Extract<SignInPayload, { readonly kind: 'oauth2' }>;

const appKey = (sourceId: string, field: 'client_id' | 'client_secret'): string =>
  `source.${sourceId}.oauth.${field}`;
const TOKEN_BYTES = 32; // number-ok: 256-bit random open-token and browser cookie entropy

function equalSecrets(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

function createStagingStore(): { store: CredentialStore; writes: StagedWrite[] } {
  const writes: StagedWrite[] = [];
  return {
    writes,
    store: {
      get: async () => null,
      set: async (key, secret, metadata) => {
        writes.push({ key, secret, metadata });
      },
      delete: async () => false,
      listKeys: async () => [],
      withRefreshLock: (_id, fn) => fn(),
    },
  };
}

export function createOAuthCoordinator(
  deps: SourceOperationsDeps & {
    readonly getDescriptor: (sourceId: string) => SourceDescriptor | undefined;
    readonly lifecycle: SignInLifecycle;
  },
) {
  const { lifecycle } = deps;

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

  const findOAuth = (
    match: (payload: OAuthPayload) => boolean,
  ): { record: SignInRecord; payload: OAuthPayload } | null => {
    const record = lifecycle.findLive((r) => r.payload?.kind === 'oauth2' && match(r.payload));
    return record?.payload?.kind === 'oauth2' ? { record, payload: record.payload } : null;
  };

  return {
    async begin(
      record: SignInRecord,
      descriptor: SourceDescriptor,
      auth: OAuth2Spec,
    ): Promise<SignInStep | null> {
      const idRec = await deps.credentialStore.get(appKey(descriptor.sourceId, 'client_id'));
      const secretRec = await deps.credentialStore.get(
        appKey(descriptor.sourceId, 'client_secret'),
      );
      if (!(await lifecycle.ensureLive(record))) return null;
      const byoClientId = idRec?.secret.trim() ?? '';
      const publisherClientId = auth.defaultClientId?.trim() ?? '';
      const usingPublisher = !byoClientId && publisherClientId.length > 0;
      const registrationUrl = auth.registrationUrl?.trim() ?? '';
      const usingDcr =
        !byoClientId && !usingPublisher && auth.dcr === true && registrationUrl.length > 0;
      const clientId = byoClientId || publisherClientId;
      const clientSecret = usingPublisher
        ? auth.defaultClientSecret?.trim() || undefined
        : secretRec?.secret;
      if (
        !usingDcr &&
        (!clientId || (!usingPublisher && auth.clientAuth !== 'none' && !clientSecret))
      ) {
        await lifecycle.end(record);
        return { kind: 'owner_step', step: 'app_registration_at_terminal' };
      }
      const authOrigin = (() => {
        try {
          return new URL(auth.authUrl).origin;
        } catch {
          return '';
        }
      })();
      if (
        !authOrigin ||
        !checkConnectorUrl({ signed: [], open: [authOrigin] }, auth.authUrl).ok ||
        !checkConnectorUrl(descriptor.http, auth.tokenUrl).ok ||
        (usingDcr && !checkConnectorUrl(descriptor.http, registrationUrl).ok)
      ) {
        throw new EngineApiError('bad_request', 'Source sign-in host is not declared.');
      }

      const loopbackCallbackUrl = (): string => {
        const route = deps.signInCallbackPath.startsWith('/')
          ? deps.signInCallbackPath
          : `/${deps.signInCallbackPath}`;
        if (deps.host && deps.port !== undefined) {
          return `http://${deps.host}:${deps.port}${route}`;
        }
        return engineUrl(deps.signInCallbackPath).toString();
      };
      const relayUrl = usingPublisher ? (auth.callbackRelayUrl?.trim() ?? '') : '';
      // Publisher Desktop clients (no callbackRelayUrl) require a loopback redirect_uri even when
      // dashboardBaseUrl is a remote HTTPS origin (e.g. Tailscale Serve).
      const redirectUri = relayUrl
        ? relayUrl
        : usingPublisher
          ? loopbackCallbackUrl()
          : engineUrl(deps.signInCallbackPath).toString();
      let relayState: string | undefined;
      if (relayUrl) {
        const nonce = randomBytes(TOKEN_BYTES).toString('base64url');
        const payloadJson = JSON.stringify({
          v: 1,
          origin: engineUrl('/').origin,
          source: descriptor.sourceId,
          nonce,
          iat: Math.floor((deps.nowMs ?? Date.now)() / 1_000), // number-ok: unix seconds for OAuth relay iat
        });
        const seg = Buffer.from(payloadJson, 'utf8').toString('base64url');
        const sig = createHmac('sha256', randomBytes(TOKEN_BYTES))
          .update(seg, 'ascii')
          .digest('base64url');
        relayState = `${seg}.${sig}`;
      }
      const begun = await beginOAuth2(auth, {
        redirectUri,
        ...(clientId ? { clientId } : {}),
        ...(usingDcr ? { registrationUrl } : {}),
        ...(relayState ? { state: relayState } : {}),
        limits: deps.limits,
      });
      if (!(await lifecycle.ensureLive(record))) return null;

      const openToken = randomBytes(TOKEN_BYTES).toString('base64url');
      record.payload = {
        kind: 'oauth2',
        openToken,
        state: begun.state,
        authorizeUrl: begun.authorizeUrl,
        redirectUri,
        codeVerifier: begun.codeVerifier,
        clientId: begun.clientId || clientId,
        clientSecret: begun.clientSecret ?? clientSecret,
        provenance: usingPublisher || usingDcr ? 'publisher' : 'byo',
        cookieValue: null,
      };
      const openUrl = engineUrl(deps.signInOpenPath);
      openUrl.searchParams.set('token', openToken);
      return { kind: 'open_address', address: openUrl.toString() };
    },

    async openSignIn(input: SignInOpenInput): Promise<SignInOpenOutcome> {
      const token = typeof input.token === 'string' ? input.token : '';
      const hit = token ? findOAuth((p) => p.openToken === token) : null;
      if (!hit) return { kind: 'refused' };
      hit.payload.openToken = null;
      hit.payload.cookieValue = randomBytes(TOKEN_BYTES).toString('base64url');
      return {
        kind: 'redirect',
        location: hit.payload.authorizeUrl,
        cookie_value: hit.payload.cookieValue,
        expires_at: hit.record.endsAt,
      };
    },

    async completeCallback(input: SignInCallbackInput): Promise<SignInCallbackOutcome> {
      const state = typeof input.state === 'string' ? input.state : '';
      const hit = state ? findOAuth((p) => p.state === state) : null;
      if (!hit) return 'refused';
      const { record, payload } = hit;
      if (
        typeof input.cookie !== 'string' ||
        !input.cookie ||
        !payload.cookieValue ||
        !equalSecrets(input.cookie, payload.cookieValue)
      ) {
        return 'refused';
      }

      payload.state = null;
      payload.openToken = null;
      const refuse = async (): Promise<'refused'> => {
        await lifecycle.end(record);
        return 'refused';
      };

      const descriptor = deps.getDescriptor(record.sourceId);
      if (
        input.error !== undefined ||
        !input.code ||
        !descriptor ||
        descriptor.auth.kind !== 'oauth2' ||
        !checkConnectorUrl(descriptor.http, descriptor.auth.tokenUrl).ok ||
        !(await lifecycle.ensureLive(record))
      ) {
        return refuse();
      }

      const accountId = record.existingAccountId ?? `acct_${randomUUID()}`;
      const staging = createStagingStore();
      try {
        await completeOAuth2(descriptor.auth, staging.store, accountId, {
          code: input.code,
          redirectUri: payload.redirectUri,
          codeVerifier: payload.codeVerifier,
          clientId: payload.clientId,
          clientSecret: payload.clientSecret,
          provenance: payload.provenance,
          limits: deps.limits,
          nowMs: deps.nowMs,
        });
      } catch {
        return refuse();
      }
      if (staging.writes.length === 0) return refuse();

      return lifecycle.withSourceLock(record.sourceId, async () => {
        try {
          if (!(await lifecycle.ensureLive(record))) return 'refused';
          const current = record.existingAccountId
            ? await deps.store.getAccount(record.existingAccountId)
            : null;
          if (record.existingAccountId && (!current || current.source !== record.sourceId)) {
            return refuse();
          }
          const committed = await deps.credentialStore.withRefreshLock(accountId, async () => {
            const previous = await snapshotCredentials(
              deps.credentialStore,
              staging.writes.map((w) => w.key),
            );
            return lifecycle.commit(record, async () => {
              await applyCredentialWrites(record, deps.credentialStore, previous, staging.writes);
              await activateAccount(record, deps.store, current, {
                id: accountId,
                source: record.sourceId,
                part: descriptor.parts[0]?.partId ?? 'default',
                externalId: accountId,
                displayName: current?.display_name ?? descriptor.displayName,
              });
            });
          });
          return committed ? 'done' : 'refused';
        } catch {
          return refuse();
        }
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
      await deps.credentialStore.set(appKey(source, 'client_id'), clientId, {
        client_id: clientId,
      });
      const secretKey = appKey(source, 'client_secret');
      if (clientSecret) {
        await deps.credentialStore.set(secretKey, clientSecret, { client_id: clientId });
      } else {
        await deps.credentialStore.delete(secretKey);
      }
    },

    revoke(
      descriptor: SourceDescriptor,
      auth: OAuth2Spec,
      accountId: string,
    ): Promise<OAuth2RevocationResult> {
      const effectiveAuth: OAuth2Spec =
        auth.revocationUrl && !checkConnectorUrl(descriptor.http, auth.revocationUrl).ok
          ? { ...auth, revocationUrl: undefined }
          : auth;
      return revokeOAuth2(effectiveAuth, deps.credentialStore, accountId, deps.limits);
    },
  };
}
