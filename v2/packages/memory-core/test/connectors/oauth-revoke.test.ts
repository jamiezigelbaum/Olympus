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

async function withProvider(
  status: number,
  run: (requests: Request[]) => Promise<void>,
  respond = () => new Response(null, { status }),
) {
  const requests: Request[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      requests.push(new Request(input, init));
      return respond();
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

interface RevocationCall {
  label: string;
  removesKey?: string;
}

async function runRevocation(failAt?: number) {
  const store = await seedCredentials(true);
  const calls: RevocationCall[] = [];
  const fault = new Error('scripted revocation failure');
  function record(label: string, removesKey?: string) {
    calls.push({ label, removesKey });
    if (calls.length - 1 === failAt) throw fault;
  }

  const recordingStore = new Proxy(store, {
    get(target, property, receiver) {
      const method = Reflect.get(target, property, receiver);
      if (typeof method !== 'function') return method;
      return async (...args: unknown[]) => {
        const key = typeof args[0] === 'string' ? args[0] : undefined;
        const name = String(property);
        record(
          key === undefined ? `store.${name}` : `store.${name}(${key})`,
          name === 'delete' ? key : undefined,
        );
        return Reflect.apply(method, target, args);
      };
    },
  });

  function providerResponse() {
    record('provider request');
    return new Proxy(new Response('fixture reply'), {
      get(target, property) {
        const name = `provider response.${String(property)}`;
        const member = Reflect.get(target, property, target);
        if (typeof member === 'function') {
          return (...args: unknown[]) => {
            record(name);
            return Reflect.apply(member, target, args);
          };
        }
        record(name);
        if (property !== 'body' || !member) return member;
        return new Proxy(member as ReadableStream, {
          get(stream, methodName) {
            const method = Reflect.get(stream, methodName, stream);
            if (typeof method !== 'function') return method;
            return async (...args: unknown[]) => {
              record(`${name}.${String(methodName)}`);
              return Reflect.apply(method, stream, args);
            };
          },
        });
      },
    });
  }

  let outcome: unknown;
  await withProvider(
    200,
    async () => {
      try {
        outcome = await revokeOAuth2({ ...auth, revocationUrl }, recordingStore, accountId, limits);
      } catch (error) {
        outcome = error === fault ? 'threw scripted failure' : error;
      }
    },
    providerResponse,
  );
  const remainingKeys = await store.listKeys(`${accountId}.oauth.`);
  return { calls, outcome, remainingKeys };
}

test('revokeOAuth2 removes all keys even when the token read before the guarded block fails', async () => {
  const clean = await runRevocation();
  expect(clean.outcome).toBe('confirmed');
  expect(clean.remainingKeys).toEqual([]);
  expect(clean.calls.flatMap(({ removesKey }) => (removesKey ? [removesKey] : [])).sort()).toEqual(
    [oauthAccessKey(accountId), oauthRefreshKey(accountId), oauthClientSecretKey(accountId)].sort(),
  );

  const actual = [];
  const expected = [];
  for (const [index, call] of clean.calls.entries()) {
    const replay = await runRevocation(index);
    expect(replay.calls.slice(0, index + 1)).toEqual(clean.calls.slice(0, index + 1));
    actual.push({
      call: call.label,
      outcome: replay.outcome,
      ...(call.removesKey ? {} : { remainingKeys: replay.remainingKeys }),
    });
    expected.push(
      call.removesKey
        ? { call: call.label, outcome: 'threw scripted failure' }
        : { call: call.label, outcome: 'not_confirmed', remainingKeys: [] },
    );
  }
  expect(actual).toEqual(expected);
});
