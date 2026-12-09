import { createServer, type RequestListener } from 'node:http';
import { expect, test } from '../../../../testkit.ts';
import type { NormalizedBatch } from '../../src/contracts/connector.ts';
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

async function withHttp(handler: RequestListener, run: (url: string) => Promise<void>) {
  const server = createServer(handler);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Loopback listener did not get a port');
    }
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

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
