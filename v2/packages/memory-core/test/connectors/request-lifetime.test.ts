import { expect, test } from '../../../../testkit.ts';
import type { ConnectorHttpResponse } from '../../src/contracts/connector.ts';
import { createQueue } from '../../src/queue/index.ts';
import {
  addAccount,
  descriptor,
  epoch,
  limits,
  queueDeps,
  scriptedConnector,
  source,
  withStore,
} from '../queue/fixture.ts';
import { withHttp } from './local-http-fixture.ts';

test('connector HTTP counts streamed bytes and refuses an oversized response before EOF', async () => {
  await withStore(async (store) => {
    await addAccount(store);
    const settings = {
      ...limits,
      EXTRACT_MAX_FILE_BYTES: 6,
      CONNECTOR_HTTP_STALL_MS: 250,
      CONNECTOR_HTTP_MAX_RETRIES: 0,
    };
    let oversizedChunks = 0;
    await withHttp(
      (req, res) => {
        res.writeHead(200, { 'transfer-encoding': 'chunked' });
        res.write('éé');
        if (req.url === '/at-limit') {
          res.end('é');
        } else {
          oversizedChunks += 1;
          res.write('éé');
          oversizedChunks += 1;
          // Keep the stream open. Rejecting after buffering the whole response cannot pass.
        }
      },
      async (origin) => {
        const responses: ConnectorHttpResponse[] = [];
        const connector = scriptedConnector(
          async (ctx) => {
            for (const path of ['/at-limit', '/oversized']) {
              responses.push(await ctx.http({ method: 'GET', url: origin + path }));
            }
            return { outcome: 'ok', items_emitted: 0 };
          },
          { ...descriptor, http: { signed: [origin] } },
        );
        const queue = createQueue({ ...queueDeps(store, [connector]), limits: settings });
        try {
          const report = await queue.requestFreshness({ source }, { force: true });
          expect(report.sources.map(({ outcome }) => outcome)).toEqual(['synced']);
          expect(oversizedChunks).toBe(2);
          const [exact, oversized] = responses;
          expect(exact?.outcome === 'ok' && exact.bodyText).toBe('ééé');
          expect(oversized?.outcome).toBe('item_bad');
          expect(oversized?.outcome === 'item_bad' && oversized.message).toMatch(
            /too[ _-]large|larger|exceed.*limit/i,
          );
          expect(oversized && 'bodyBytes' in oversized).toBe(false);
          expect(oversized && 'bodyText' in oversized).toBe(false);
        } finally {
          await queue.stop();
        }
      },
    );
  });
});

test('each metered request spends or releases its reservation before the next request', async () => {
  await withStore(async (store) => {
    await addAccount(store);
    const bucket = 'fixture-request-lifetime';
    const cost = 100;
    const day = new Date(epoch).toISOString().slice(0, 10);
    const settings = { ...limits, X_BOOKMARKS_DAILY_CAP_MICROUSD: 2 * cost };
    const seen: (string | undefined)[] = [];
    await withHttp(
      (req, res) => {
        seen.push(req.url);
        if (req.url === '/refused') res.writeHead(400).end();
        else res.writeHead(200).end('fixture page');
      },
      async (origin) => {
        const outcomes: string[] = [];
        const spendAfterRequest: number[] = [];
        const connector = scriptedConnector(
          async (ctx) => {
            for (const path of ['/paid-first', '/unused', '/refused', '/paid-last']) {
              const reply = await ctx.http({
                method: 'GET',
                url: origin + path,
                spend:
                  path === '/unused'
                    ? { max_cost_microusd: 0 }
                    : {
                        max_cost_microusd: cost,
                        billed: () => ({ units: 1, cost_microusd: cost }),
                      },
              });
              outcomes.push(reply.outcome);
              spendAfterRequest.push((await store.getDailySpending(bucket, day)).total_microusd);
            }
            return { outcome: 'ok', items_emitted: 0 };
          },
          {
            ...descriptor,
            http: { signed: [origin] },
            parts: [
              {
                ...descriptor.parts[0]!,
                costModel: {
                  kind: 'metered',
                  bucket,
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
          expect(report.sources.map(({ outcome }) => outcome)).toEqual(['synced']);
          expect({ seen, outcomes, spendAfterRequest }).toEqual({
            seen: ['/paid-first', '/unused', '/refused', '/paid-last'],
            outcomes: ['ok', 'ok', 'item_bad', 'ok'],
            spendAfterRequest: [cost, cost, cost, 2 * cost],
          });
        } finally {
          await queue.stop();
        }
      },
    );
  });
});
