import { expect, test } from '../../../../testkit.ts';
import {
  completeOAuth2,
  oauthAccessKey,
  oauthRefreshKey,
  type OAuth2Spec,
  refreshOAuth2Token,
  revokeOAuth2,
} from '../../src/connectors/oauth.ts';
import { checkConnectorUrl } from '../../src/contracts/connector.ts';
import { epoch, limits, makeCredentials } from '../queue/fixture.ts';

const origin = 'https://oauth-fixture.invalid';
const otherHost = 'https://other-fixture.invalid';
const refused = 'http://oauth-fixture.invalid/refused';
const accountId = 'oauth-fixture-account';
const http = { signed: [origin] };
const auth = {
  kind: 'oauth2',
  authUrl: `${origin}/authorize`,
  tokenUrl: `${origin}/token`,
  revocationUrl: `${origin}/revoke`,
  scopes: [],
  pkce: true,
  clientAuth: 'none',
} satisfies OAuth2Spec;

type Operation = 'exchange' | 'refresh' | 'revoke';

async function runOAuth(operation: Operation, spec: OAuth2Spec) {
  const store = makeCredentials();
  await store.set(oauthRefreshKey(accountId), 'fixture-refresh', { account_id: accountId });
  try {
    switch (operation) {
      case 'exchange':
        await completeOAuth2(spec, store, accountId, {
          code: 'fixture-code',
          redirectUri: 'https://client-fixture.invalid/callback',
          limits,
        });
        return (await store.get(oauthAccessKey(accountId)))?.secret;
      case 'refresh':
        return await refreshOAuth2Token(spec, store, accountId, { limits, nowMs: () => epoch });
      case 'revoke':
        await revokeOAuth2(spec, store, accountId, limits);
        return 'revoked';
    }
  } catch {
    return 'error';
  }
}

interface ScriptedRequest {
  readonly url: string;
  readonly redirect: Request['redirect'];
}

async function withScriptedRedirect(run: (requests: ScriptedRequest[]) => Promise<void>) {
  const requests: ScriptedRequest[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const req = new Request(input, init);
      requests.push({ url: req.url, redirect: req.redirect });
      if (new URL(req.url).origin !== origin) {
        return Response.json({ access_token: 'fixture-token' });
      }

      const location = `${otherHost}/landed`;
      if (req.redirect === 'manual') {
        return new Response(null, { status: 302, headers: { location } });
      }
      if (req.redirect === 'error') throw new TypeError('Scripted redirect refused');
      // Mirror Fetch's default behavior and record the request at the redirect destination.
      requests.push({ url: location, redirect: req.redirect });
      return Response.json({ access_token: 'fixture-token' });
    },
    originalFetch,
  );
  try {
    await run(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

for (const operation of ['exchange', 'refresh', 'revoke'] as const) {
  test(`A21: OAuth ${operation} sends nothing to an address refused by checkConnectorUrl`, async () => {
    expect(checkConnectorUrl(http, refused).ok).toBe(false);
    await withScriptedRedirect(async (requests) => {
      const outcome = await runOAuth(operation, {
        ...auth,
        tokenUrl: refused,
        revocationUrl: refused,
      });
      expect({ requests, refused: outcome === 'error' || outcome === null }).toEqual({
        requests: [],
        refused: true,
      });
    });
  });

  test(`A21: OAuth ${operation} rejects a 302 without reaching the other host`, async () => {
    const firstUrl = operation === 'revoke' ? auth.revocationUrl : auth.tokenUrl;
    expect(checkConnectorUrl(http, firstUrl).ok).toBe(true);
    await withScriptedRedirect(async (requests) => {
      const outcome = await runOAuth(operation, auth);
      expect({ requests, refused: outcome === 'error' || outcome === null }).toEqual({
        requests: [{ url: firstUrl, redirect: 'manual' }],
        refused: true,
      });
    });
  });
}
