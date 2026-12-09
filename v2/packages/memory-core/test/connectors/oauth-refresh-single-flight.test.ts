import { expect, test } from '../../../../testkit.ts';
import type { CreateQueue } from '../../src/contracts/queue.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  descriptor,
  epoch,
  queueDeps,
  queueRoots,
  scriptedConnector,
  signal,
  source,
  until,
  withStore,
} from '../queue/fixture.ts';

test('two syncs for one expired OAuth account make one refresh request', async () => {
  await withStore(async (store, dir) => {
    const account = await addAccount(store);
    const bothSyncing = signal();
    const releaseRefresh = signal();
    const recordsUrl = 'https://fixture.invalid/records';
    const tokenUrl = 'https://fixture.invalid/token';
    let entrants = 0;
    let refreshes = 0;
    let authorized = 0;
    const connector = scriptedConnector(
      async (ctx) => {
        expect(ctx.accountId).toBe(account.id);
        entrants += 1;
        if (entrants === 2) {
          bothSyncing.resolve();
        }
        await bothSyncing.promise;
        const result = await ctx.http({ method: 'GET', url: recordsUrl });
        return { outcome: result.outcome, items_emitted: 0 };
      },
      {
        ...descriptor,
        // Amendment 21: only the declared origin receives signed requests.
        http: { signed: ['https://fixture.invalid'] },
        auth: {
          kind: 'oauth2',
          authUrl: 'https://fixture.invalid/authorize',
          tokenUrl,
          scopes: [],
          pkce: true,
          clientAuth: 'none',
        },
      },
    );
    const deps = { ...queueDeps(store, [connector]), ...queueRoots(dir), nowMs: () => epoch };
    const accessKey = `${account.id}.oauth.access_token`;
    const refreshKey = `${account.id}.oauth.refresh_token`;
    await deps.credentialStore.set(accessKey, 'expired-fixture-access', {
      account_id: account.id,
      client_id: 'fixture-client',
      expires_at: epoch - 1,
    });
    await deps.credentialStore.set(refreshKey, 'first-fixture-refresh', {
      account_id: account.id,
      client_id: 'fixture-client',
    });
    const credentials = deps.credentialStore;
    let staleReads = 0;
    let lockRequests = 0;
    const racingDeps = {
      ...deps,
      credentialStore: {
        ...credentials,
        async get(key: string) {
          const value = await credentials.get(key);
          if (key === accessKey && value?.secret === 'expired-fixture-access') {
            staleReads += 1;
          }
          return value;
        },
        async withRefreshLock<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
          lockRequests += 1;
          return credentials.withRefreshLock(accountId, fn);
        },
      },
    };
    const originalFetch = globalThis.fetch;
    const fakeFetch: typeof fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const request = new Request(input, init);
        if (request.url === tokenUrl) {
          expect(request.method).toBe('POST');
          const body = new URLSearchParams(await request.text());
          expect(body.get('grant_type')).toBe('refresh_token');
          expect(body.get('refresh_token')).toBe('first-fixture-refresh');
          refreshes += 1;
          await releaseRefresh.promise;
          return Response.json({
            access_token: 'fresh-fixture-access',
            refresh_token: 'rotated-fixture-refresh',
            token_type: 'Bearer',
            expires_in: 3_600,
          });
        }
        expect(request.url).toBe(recordsUrl);
        if (request.headers.get('authorization') !== 'Bearer fresh-fixture-access') {
          return new Response(null, { status: 401 });
        }
        expect((await deps.credentialStore.get(refreshKey))?.secret).toBe(
          'rotated-fixture-refresh',
        );
        authorized += 1;
        return Response.json([]);
      },
      originalFetch,
    );

    // Separate callers share the same account and credential lock without coalescing the sync.
    const factory: CreateQueue = createQueue;
    const queues = [factory(racingDeps), factory(racingDeps)];
    globalThis.fetch = fakeFetch;
    const syncs = Promise.all(
      queues.map((queue) => queue.requestFreshness({ source }, { force: true })),
    );
    try {
      await until(
        () => refreshes > 0 && (staleReads >= 2 || lockRequests >= 2),
        'both syncs to encounter the expired account before the refresh returns',
      );
      releaseRefresh.resolve();
      const reports = await syncs;
      expect(entrants).toBe(2);
      expect(refreshes).toBe(1);
      expect(authorized).toBe(2);
      expect(reports.map((report) => report.sources[0]?.outcome)).toEqual(['synced', 'synced']);
    } finally {
      bothSyncing.resolve();
      releaseRefresh.resolve();
      await syncs.catch(() => undefined);
      try {
        await Promise.all(queues.map((queue) => queue.stop()));
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  });
});
