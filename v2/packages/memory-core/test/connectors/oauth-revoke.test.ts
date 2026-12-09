import { expect, test } from '../../../../testkit.ts';
import {
  oauthAccessKey,
  oauthClientSecretKey,
  oauthRefreshKey,
  type OAuth2Spec,
  revokeOAuth2,
} from '../../src/connectors/oauth.ts';
import { limits, makeCredentials } from '../queue/fixture.ts';

const accountId = 'revocation-fixture-account';
const origin = 'https://revocation-fixture.invalid';
const revocationUrl = `${origin}/revoke`;
const auth = {
  kind: 'oauth2',
  authUrl: `${origin}/authorize`,
  tokenUrl: `${origin}/token`,
  scopes: [],
  pkce: true,
  clientAuth: 'none',
} satisfies OAuth2Spec;

async function seedCredentials(hasTokens: boolean) {
  const store = makeCredentials();
  await store.set(oauthClientSecretKey(accountId), 'fixture-client-secret');
  if (hasTokens) {
    await store.set(oauthAccessKey(accountId), 'fixture-access');
    await store.set(oauthRefreshKey(accountId), 'fixture-refresh');
  }
  return store;
}

async function withProvider(status: number, run: (requests: Request[]) => Promise<void>) {
  const requests: Request[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requests.push(new Request(input, init));
      return new Response(null, { status });
    },
    originalFetch,
  );
  try {
    await run(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const cases = [
  ['provider confirms', revocationUrl, true, 200, [revocationUrl], 'confirmed'],
  ['no revocation address', undefined, true, 200, [], 'not_confirmed'],
  ['no token held', revocationUrl, false, 200, [], 'not_confirmed'],
  ['provider refuses', revocationUrl, true, 400, [revocationUrl], 'not_confirmed'],
] as const;

for (const [label, address, hasTokens, status, expectedUrls, value] of cases) {
  test(`revokeOAuth2 returns ${value} and removes the sign-in when ${label}`, async () => {
    const store = await seedCredentials(hasTokens);
    await withProvider(status, async (requests) => {
      const [outcome] = await Promise.allSettled([
        revokeOAuth2({ ...auth, revocationUrl: address }, store, accountId, limits),
      ]);
      expect(requests.map((request) => request.url)).toEqual(expectedUrls);
      expect(await store.listKeys(`${accountId}.oauth.`)).toEqual([]);
      expect(outcome).toEqual({ status: 'fulfilled', value });
    });
  });
}

test('revokeOAuth2 throws when removing the sign-in fails', async () => {
  const store = await seedCredentials(true);
  const failingStore = {
    ...store,
    async delete() {
      throw new Error('fixture credential removal failed');
    },
  };
  await withProvider(200, async () => {
    await expect(
      revokeOAuth2({ ...auth, revocationUrl }, failingStore, accountId, limits),
    ).rejects.toThrow('fixture credential removal failed');
  });
});
