import {
  DEFAULT_LIMITS,
  createConnectorRegistry,
  type CredentialMetadata,
  type CredentialRecord,
  type CredentialStore,
  type Store,
} from '@olympus/memory-core';
import { DROPBOX_SOURCE_DESCRIPTOR } from '../../../connectors/dropbox/src/index.ts';
import { GDRIVE_SOURCE_DESCRIPTOR } from '../../../connectors/gdrive/src/index.ts';
import { GMAIL_SOURCE_DESCRIPTOR } from '../../../connectors/gmail/src/index.ts';
import { describe, expect, test } from '../../../testkit.ts';
import type { SignInCallbackInput } from '../src/contracts.ts';
import { SIGN_IN_COOKIE_NAME } from '../src/engine/http-server.ts';
import { createEngineRouter, type RouteRuntime } from '../src/engine/routes.ts';
import { createOAuthCoordinator } from '../src/sources/oauth.ts';
import { createSignInLifecycle } from '../src/sources/sign-in.ts';

function makeMemoryCredentials(): CredentialStore {
  const map = new Map<string, { secret: string; metadata?: CredentialMetadata }>();
  return {
    async get(key): Promise<CredentialRecord | null> {
      const hit = map.get(key);
      return hit ? { key, secret: hit.secret, metadata: hit.metadata, updated_at: 0 } : null;
    },
    async set(key, secret, metadata) {
      map.set(key, { secret, metadata });
    },
    async delete(key) {
      return map.delete(key);
    },
    async listKeys(prefix) {
      return [...map.keys()].filter((k) => !prefix || k.startsWith(prefix));
    },
    async withRefreshLock(_accountId, fn) {
      return fn();
    },
  };
}

function makeCoordinator(
  credentialStore: CredentialStore,
  dashboardBaseUrl = 'http://127.0.0.1:18760',
) {
  const descriptors = new Map([
    [DROPBOX_SOURCE_DESCRIPTOR.sourceId, DROPBOX_SOURCE_DESCRIPTOR],
    [GMAIL_SOURCE_DESCRIPTOR.sourceId, GMAIL_SOURCE_DESCRIPTOR],
    [GDRIVE_SOURCE_DESCRIPTOR.sourceId, GDRIVE_SOURCE_DESCRIPTOR],
  ]);
  const lifecycle = createSignInLifecycle({
    limits: DEFAULT_LIMITS,
    nowMs: () => 1_700_000_000_000,
  });
  const coordinator = createOAuthCoordinator({
    store: {} as Store,
    credentialStore,
    limits: DEFAULT_LIMITS,
    host: '127.0.0.1',
    port: 18_760, // number-ok: default engine loopback port
    dashboardBaseUrl,
    signInOpenPath: '/v1/sign-in/open',
    signInCallbackPath: '/v1/sign-in/callback',
    nowMs: () => 1_700_000_000_000,
    getDescriptor: (id) => descriptors.get(id),
    lifecycle,
    connectors: [],
    queue: {} as never,
    connectorRegistry: createConnectorRegistry([...descriptors.values()]),
  });
  return { coordinator, lifecycle };
}

describe('Publisher OAuth defaults (relay + Google Desktop)', () => {
  test('Dropbox uses publisher PKCE app key and signed auth.olympusplugin.ai callback relay state', async () => {
    const sid = DROPBOX_SOURCE_DESCRIPTOR.sourceId;
    const creds = makeMemoryCredentials();
    const { coordinator, lifecycle } = makeCoordinator(creds);
    const rec = lifecycle.beginRecord(sid, undefined);
    const step = await coordinator.begin(
      rec,
      DROPBOX_SOURCE_DESCRIPTOR,
      DROPBOX_SOURCE_DESCRIPTOR.auth as Extract<
        typeof DROPBOX_SOURCE_DESCRIPTOR.auth,
        { kind: 'oauth2' }
      >,
    );
    expect(step?.kind).toBe('open_address');
    const openUrl = new URL((step as { address: string }).address);
    const opened = await coordinator.openSignIn({ token: openUrl.searchParams.get('token') ?? '' });
    expect(opened.kind).toBe('redirect');
    if (opened.kind !== 'redirect') return;

    const authUrl = new URL(opened.location);
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe('https://www.dropbox.com/oauth2/authorize');
    expect(authUrl.searchParams.get('client_id')).toBe('1y1l05nqd24xaaw');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(
      'https://auth.olympusplugin.ai/oauth/callback/',
    );
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');

    const state = authUrl.searchParams.get('state') ?? '';
    const [seg, sig] = state.split('.');
    expect(seg).toBeTruthy();
    expect(sig).toBeTruthy();
    const payload = JSON.parse(Buffer.from(seg!, 'base64url').toString('utf8')) as {
      v: number;
      origin: string;
      source: string;
      nonce: string;
      iat: number;
    };
    expect(payload.v).toBe(1);
    expect(payload.origin).toBe('http://127.0.0.1:18760');
    expect(payload.source).toBe(sid);
    expect(payload.nonce).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
    expect(payload.iat).toBe(1_700_000_000);
  });

  test('Gmail and Google Drive use publisher Google Desktop client on loopback callback', async () => {
    for (const desc of [GMAIL_SOURCE_DESCRIPTOR, GDRIVE_SOURCE_DESCRIPTOR]) {
      const creds = makeMemoryCredentials();
      const { coordinator, lifecycle } = makeCoordinator(creds);
      const rec = lifecycle.beginRecord(desc.sourceId, undefined);
      const step = await coordinator.begin(
        rec,
        desc,
        desc.auth as Extract<typeof desc.auth, { kind: 'oauth2' }>,
      );
      expect(step?.kind).toBe('open_address');
      const openUrl = new URL((step as { address: string }).address);
      const opened = await coordinator.openSignIn({
        token: openUrl.searchParams.get('token') ?? '',
      });
      expect(opened.kind).toBe('redirect');
      if (opened.kind !== 'redirect') continue;

      const authUrl = new URL(opened.location);
      expect(authUrl.searchParams.get('client_id')).toBe(
        '1027907846009-bsl76vuivvlt8hk4d073emj825tei5kd.apps.googleusercontent.com',
      );
      expect(authUrl.searchParams.get('redirect_uri')).toBe(
        'http://127.0.0.1:18760/v1/sign-in/callback',
      );
      expect(rec.payload?.kind).toBe('oauth2');
      if (rec.payload?.kind === 'oauth2') {
        expect(rec.payload.clientSecret).toBeTruthy();
        expect(rec.payload.provenance).toBe('publisher');
      }
    }
  });

  test('BYO credentials override publisher client and use direct loopback callback', async () => {
    const sid = DROPBOX_SOURCE_DESCRIPTOR.sourceId;
    const creds = makeMemoryCredentials();
    await creds.set(`source.${sid}.oauth.client_id`, 'my-byo-id');
    await creds.set(`source.${sid}.oauth.client_secret`, 'my-byo-secret');
    const { coordinator, lifecycle } = makeCoordinator(creds);
    const rec = lifecycle.beginRecord(sid, undefined);
    const step = await coordinator.begin(
      rec,
      DROPBOX_SOURCE_DESCRIPTOR,
      DROPBOX_SOURCE_DESCRIPTOR.auth as Extract<
        typeof DROPBOX_SOURCE_DESCRIPTOR.auth,
        { kind: 'oauth2' }
      >,
    );
    expect(step?.kind).toBe('open_address');
    const openUrl = new URL((step as { address: string }).address);
    const opened = await coordinator.openSignIn({ token: openUrl.searchParams.get('token') ?? '' });
    expect(opened.kind).toBe('redirect');
    if (opened.kind !== 'redirect') return;

    const authUrl = new URL(opened.location);
    expect(authUrl.searchParams.get('client_id')).toBe('my-byo-id');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(
      'http://127.0.0.1:18760/v1/sign-in/callback',
    );
    expect(rec.payload?.kind === 'oauth2' ? rec.payload.provenance : null).toBe('byo');
  });

  test('Engine router accepts /oauth/callback/:source and standard OAuth extra query params', async () => {
    const sid = DROPBOX_SOURCE_DESCRIPTOR.sourceId;
    const seen: Array<{ state: string; code?: string; cookie: string | null }> = [];
    const router = createEngineRouter({
      limits: DEFAULT_LIMITS,
      isAllowedHost: () => true,
      signInDoor: {
        openSignIn: async () => ({ kind: 'refused' }),
        completeCallback: async (input: SignInCallbackInput) => {
          seen.push({ state: input.state, code: input.code, cookie: input.cookie });
          return 'done';
        },
        storeSecret: async () => {},
      },
    } as unknown as RouteRuntime);

    const res = await router({
      method: 'GET',
      path: `/oauth/callback/${sid}`,
      query: new URLSearchParams({
        state: 'relay-state-123',
        code: 'auth-code-456',
        scope: 'openid email',
        authuser: '0',
        prompt: 'consent',
      }),
      headers: { host: '127.0.0.1:18760' },
      cookies: { [SIGN_IN_COOKIE_NAME]: 'cookie-val' },
      readJsonBody: async () => ({}),
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([
      { state: 'relay-state-123', code: 'auth-code-456', cookie: 'cookie-val' },
    ]);
  });

  test('Remote HTTPS dashboardBaseUrl (Tailscale Serve) sets Dropbox relay origin to HTTPS while keeping Google Desktop on loopback', async () => {
    const tailscaleUrl = 'https://sparta.tail5e5fdd.ts.net';
    const creds = makeMemoryCredentials();
    const { coordinator, lifecycle } = makeCoordinator(creds, tailscaleUrl);

    const dbxRec = lifecycle.beginRecord(DROPBOX_SOURCE_DESCRIPTOR.sourceId, undefined);
    const dbxStep = await coordinator.begin(
      dbxRec,
      DROPBOX_SOURCE_DESCRIPTOR,
      DROPBOX_SOURCE_DESCRIPTOR.auth as Extract<
        typeof DROPBOX_SOURCE_DESCRIPTOR.auth,
        { kind: 'oauth2' }
      >,
    );
    expect(dbxStep?.kind).toBe('open_address');
    expect(
      (dbxStep as { address: string }).address.startsWith(`${tailscaleUrl}/v1/sign-in/open`),
    ).toBe(true);
    const dbxOpen = await coordinator.openSignIn({
      token: new URL((dbxStep as { address: string }).address).searchParams.get('token') ?? '',
    });
    expect(dbxOpen.kind).toBe('redirect');
    if (dbxOpen.kind === 'redirect') {
      const state = new URL(dbxOpen.location).searchParams.get('state') ?? '';
      const payload = JSON.parse(
        Buffer.from(state.split('.')[0]!, 'base64url').toString('utf8'),
      ) as {
        origin: string;
      };
      expect(payload.origin).toBe(tailscaleUrl);
    }

    const gmRec = lifecycle.beginRecord(GMAIL_SOURCE_DESCRIPTOR.sourceId, undefined);
    const gmStep = await coordinator.begin(
      gmRec,
      GMAIL_SOURCE_DESCRIPTOR,
      GMAIL_SOURCE_DESCRIPTOR.auth as Extract<
        typeof GMAIL_SOURCE_DESCRIPTOR.auth,
        { kind: 'oauth2' }
      >,
    );
    expect(gmStep?.kind).toBe('open_address');
    const gmOpen = await coordinator.openSignIn({
      token: new URL((gmStep as { address: string }).address).searchParams.get('token') ?? '',
    });
    expect(gmOpen.kind).toBe('redirect');
    if (gmOpen.kind === 'redirect') {
      expect(new URL(gmOpen.location).searchParams.get('redirect_uri')).toBe(
        'http://127.0.0.1:18760/v1/sign-in/callback',
      );
    }
  });
});
