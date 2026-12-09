import { expect, test } from '../../../../testkit.ts';
import type { ConnectorHttpResponse, NormalizedBatch } from '../../src/contracts/connector.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  descriptor,
  epoch,
  item,
  limits,
  part,
  queueDeps,
  scriptedConnector,
  signal,
  source,
  storedItems,
  withStore,
} from '../queue/fixture.ts';
import { withHttp } from './local-http-fixture.ts';

test('(a) signed HTTP sync resumes its cursor and keeps a conversation across contexts', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const requests: string[] = [];
    const keyHeader = 'x-fixture-key';
    const syntheticKey = 'synthetic-sign-in';
    await withHttp(
      (req, res) => {
        if (req.headers[keyHeader] !== syntheticKey) {
          res.writeHead(401).end();
          return;
        }
        const page = req.url === '/records?after=one' ? 'two' : 'one';
        requests.push(page);
        const batch: NormalizedBatch = {
          ...(page === 'one'
            ? { conversations: [{ external_id: 'trail-chat', title: 'Trail Chat', kind: 'group' }] }
            : {}),
          items: [{ ...item(page), conversation_external_id: 'trail-chat' }],
          cursor: { after: page },
        };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(batch));
      },
      async (url) => {
        const known: boolean[] = [];
        const connector = scriptedConnector(
          async (ctx) => {
            const { after } = await ctx.getCursor();
            if (after === 'one') {
              known.push(await ctx.isKnownExternalId('one'));
            }
            const response = await ctx.http({
              method: 'GET',
              url: `${url}/records${after === 'one' ? '?after=one' : ''}`,
            });
            if (response.outcome !== 'ok') {
              return { outcome: response.outcome, items_emitted: 0 };
            }
            const { accepted } = await ctx.emit(JSON.parse(response.bodyText) as NormalizedBatch);
            return { outcome: 'ok', items_emitted: accepted };
          },
          {
            ...descriptor,
            http: { signed: [url] },
            auth: {
              kind: 'api_key',
              label: 'Fixture sign-in',
              placement: { in: 'header', name: keyHeader },
            },
          },
        );
        const deps = queueDeps(store, [connector]);
        await deps.credentialStore.set(`${account.id}.api_key`, syntheticKey, {
          account_id: account.id,
        });
        const queue = createQueue(deps);
        try {
          for (const _page of ['one', 'two']) {
            const report = await queue.requestFreshness({ source }, { force: true });
            expect(
              report.sources.map(({ outcome, items_emitted }) => [outcome, items_emitted]),
            ).toEqual([['synced', 1]]);
          }
          expect(requests).toEqual(['one', 'two']);
          expect(known).toEqual([true]);
          expect(JSON.parse((await store.getAccount(account.id))!.cursor_json)).toEqual({
            after: 'two',
          });
          const rows = new Map((await storedItems(store)).map((row) => [row.external_id, row]));
          const conversation = rows.get('one')?.conversation_id;
          expect(conversation).toBeTruthy();
          expect(rows.get('two')?.conversation_id).toBe(conversation);
        } finally {
          await queue.stop();
        }
      },
    );
  });
});

test('(g) concurrent metered sends share one daily cap', async () => {
  await withStore(async (store) => {
    const cost = 100;
    const cap = 300;
    const bucket = 'fixture-pages';
    const entrants = signal();
    const settings = { ...limits, X_BOOKMARKS_DAILY_CAP_MICROUSD: cap };
    let ready = 0;
    let sent = 0;
    const accountNames = ['north', 'south', 'west'];
    for (const name of accountNames) {
      await store.upsertAccount({ source, part, external_account_id: name, display_name: name });
    }
    await withHttp(
      (_req, res) => {
        sent += 1;
        res.writeHead(200).end('one metered page');
      },
      async (url) => {
        const connector = scriptedConnector(
          async (ctx) => {
            ready += 1;
            if (ready === accountNames.length) {
              entrants.resolve();
            }
            await entrants.promise;
            for (const _page of [1, 2, 3, 4]) {
              const response = await ctx.http({ method: 'GET', url });
              if (response.outcome !== 'ok') {
                break;
              }
              await ctx.recordSpend({ bucket, units: 1, cost_microusd: cost });
            }
            return { outcome: 'ok', items_emitted: 0 };
          },
          {
            ...descriptor,
            http: { signed: [url] },
            parts: [
              {
                ...descriptor.parts[0]!,
                costModel: {
                  kind: 'metered',
                  bucket,
                  estimated_microusd_per_item: cost,
                  daily_cap_limit_name: 'X_BOOKMARKS_DAILY_CAP_MICROUSD',
                },
              },
            ],
          },
        );
        const queue = createQueue({
          ...queueDeps(store, [connector]),
          limits: settings,
          nowMs: () => epoch,
        });
        try {
          const report = await queue.requestFreshness({ source }, { force: true });
          expect(report.sources).toHaveLength(accountNames.length);
          expect(ready).toBe(accountNames.length);
          const spent = await store.getDailySpending(
            bucket,
            new Date(epoch).toISOString().slice(0, 10),
          );
          expect(spent.total_microusd).toBe(sent * cost);
          expect(spent.total_microusd).toBeGreaterThanOrEqual(cap);
          expect(spent.total_microusd).toBeLessThanOrEqual(cap + cost);
        } finally {
          entrants.resolve();
          await queue.stop();
        }
      },
    );
  });
});

test('(i) queue signs the declared origin and refuses other origins before sending', async () => {
  await withStore(async (store) => {
    const account = await addAccount(store);
    const keyHeader = 'x-fixture-key';
    const syntheticKey = 'synthetic-sign-in';
    const sent: { path: string | undefined; signed: boolean }[] = [];
    const diverted: (string | undefined)[] = [];
    await withHttp(
      (req, res) => {
        diverted.push(req.url);
        res.writeHead(200).end('wrong origin');
      },
      async (other) => {
        await withHttp(
          (req, res) => {
            sent.push({ path: req.url, signed: req.headers[keyHeader] === syntheticKey });
            if (req.url === '/redirect') {
              res.writeHead(302, { location: `${other}/redirect-target` }).end();
            } else {
              res.writeHead(200).end('declared origin');
            }
          },
          async (origin) => {
            const replies: ConnectorHttpResponse[] = [];
            const privateAddress = 'https://192.168.10.20/private-path?marker=private-query';
            const attemptedPrivate: string[] = [];
            const originalFetch = globalThis.fetch;
            const connector = scriptedConnector(
              async (ctx) => {
                for (const url of [
                  `${origin}/allowed`,
                  `${other}/unlisted-path?marker=unlisted-query`,
                  `${origin}/redirect`,
                  origin.replace('127.0.0.1', 'localhost'),
                  privateAddress,
                ]) {
                  replies.push(await ctx.http({ method: 'GET', url }));
                }
                return { outcome: 'ok', items_emitted: 0 };
              },
              {
                ...descriptor,
                http: { signed: [origin] },
                auth: {
                  kind: 'api_key',
                  label: 'Fixture sign-in',
                  placement: { in: 'header', name: keyHeader },
                },
              },
            );
            const deps = queueDeps(store, [connector]);
            await deps.credentialStore.set(`${account.id}.api_key`, syntheticKey);
            const queue = createQueue(deps);
            // Record attempts at the private address without sending anything off this machine.
            globalThis.fetch = Object.assign(
              (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
                const url = new URL(input instanceof Request ? input.url : input);
                if (url.hostname === '192.168.10.20') {
                  attemptedPrivate.push(url.hostname);
                  return Promise.resolve(new Response('private address'));
                }
                return originalFetch(input, init);
              },
              originalFetch,
            );
            try {
              const report = await queue.requestFreshness({ source }, { force: true });
              expect(report.sources.map(({ outcome }) => outcome)).toEqual(['synced']);
            } finally {
              globalThis.fetch = originalFetch;
              await queue.stop();
            }
            expect({
              outcomes: replies.map(({ outcome, status }) => (status === 302 ? status : outcome)),
              sent,
              diverted,
              attemptedPrivate,
            }).toEqual({
              outcomes: ['ok', 'item_bad', 302, 'item_bad', 'item_bad'],
              sent: [
                { path: '/allowed', signed: true },
                { path: '/redirect', signed: true },
              ],
              diverted: [],
              attemptedPrivate: [],
            });
            for (const [index, host] of [
              [1, '127.0.0.1'],
              [3, 'localhost'],
              [4, '192.168.10.20'],
            ] as const) {
              const reply = replies[index];
              if (reply?.outcome !== 'item_bad') throw new Error(`Expected refusal for ${host}`);
              expect(reply.message).toContain(host);
              expect(reply.message).not.toMatch(
                /unlisted-path|unlisted-query|private-path|private-query/,
              );
            }
          },
        );
      },
    );
  });
});
