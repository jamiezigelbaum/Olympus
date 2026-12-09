import { expect, test } from '../../../../testkit.ts';
import type {
  ConnectorContext,
  ConnectorHttpResponse,
  ConnectorRequestSpend,
} from '../../src/contracts/connector.ts';
import { createQueue } from '../../src/queue/index.ts';
import { withHttp } from '../connectors/local-http-fixture.ts';
import {
  descriptor,
  epoch,
  limits,
  part,
  queueDeps,
  scriptedConnector,
  signal,
  source,
  withStore,
} from './fixture.ts';

const cap = 300;
const bucket = 'fixture-pages';
const day = new Date(epoch).toISOString().slice(0, 10);
const maxBody = 32;
const settings = {
  ...limits,
  PROVIDER_DAILY_CAP_MICROUSD: cap,
  EXTRACT_MAX_FILE_BYTES: maxBody,
  CONNECTOR_HTTP_MAX_RETRIES: 0,
};

type ReplyCase =
  | 'ok'
  | 'body-too-large'
  | 'throws'
  | 'negative-units'
  | 'fractional-cost'
  | 'provider-error'
  | 'no-answer'
  | 'unbilled';

function withMeteredQueue(
  run: (fixture: {
    send: (
      account: number,
      maximum: number | undefined,
      billed: number,
      ending?: ReplyCase,
    ) => Promise<{
      sent: boolean;
      result: Promise<ConnectorHttpResponse>;
      finish: () => void;
    }>;
    freshnessDuringHold: () => Promise<string | undefined>;
    recorded: () => Promise<number>;
    units: () => Promise<number>;
  }) => Promise<void>,
) {
  return withStore(async (store) => {
    const accounts = await Promise.all(
      ['north', 'south', 'west'].map((name) =>
        store.upsertAccount({ source, part, external_account_id: name, display_name: name }),
      ),
    );
    type Pending = {
      arrived: ReturnType<typeof signal>;
      release: ReturnType<typeof signal>;
      status: number;
      body: string;
      drop: boolean;
    };
    const pending = new Map<string, Pending>();
    await withHttp(
      (req, res) => {
        const call = pending.get(req.url!);
        if (!call) {
          res.writeHead(404).end();
          return;
        }
        call.arrived.resolve();
        void call.release.promise.then(() => {
          if (call.drop) res.destroy();
          else res.writeHead(call.status).end(call.body);
        });
      },
      async (url) => {
        const contexts = new Map<string, ConnectorContext>();
        const allReady = signal();
        const finishSync = signal();
        const connector = scriptedConnector(
          async (ctx) => {
            if (contexts.has(ctx.accountId)) return { outcome: 'ok', items_emitted: 0 };
            contexts.set(ctx.accountId, ctx);
            if (contexts.size === accounts.length) allReady.resolve();
            await finishSync.promise;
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
                  daily_cap_limit_name: 'PROVIDER_DAILY_CAP_MICROUSD',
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
        const sync = queue.requestFreshness({ source }, { force: true });
        try {
          await Promise.race([
            allReady.promise,
            sync.then(() => {
              if (contexts.size !== accounts.length)
                throw new Error('Some accounts never entered sync');
            }),
          ]);
          let next = 0;
          await run({
            freshnessDuringHold: async () => {
              const result = await queue.requestFreshness(
                { account_id: accounts[0]!.id },
                { force: true },
              );
              return result.sources[0]?.outcome;
            },
            recorded: async () => (await store.getDailySpending(bucket, day)).total_microusd,
            units: async () => (await store.getDailySpending(bucket, day)).total_units,
            async send(account, maximum, billed, ending = 'ok') {
              const path = `/page-${next++}`;
              const call: Pending = {
                arrived: signal(),
                release: signal(),
                status: ending === 'provider-error' ? 400 : 200,
                body: ending === 'body-too-large' ? 'z'.repeat(maxBody + 1) : String(billed),
                drop: ending === 'no-answer',
              };
              pending.set(path, call);
              const spend: ConnectorRequestSpend | undefined =
                maximum === undefined
                  ? undefined
                  : {
                      max_cost_microusd: maximum,
                      ...(ending === 'unbilled'
                        ? {}
                        : {
                            billed: (response) => {
                              if (ending === 'throws') throw new Error('Unusable provider bill');
                              return {
                                units: ending === 'negative-units' ? -1 : 1,
                                cost_microusd:
                                  ending === 'fractional-cost' ? 1.5 : Number(response.bodyText),
                              };
                            },
                          }),
                    };
              const ctx = contexts.get(accounts[account]!.id)!;
              const result = ctx.http({
                method: 'GET',
                url: url + path,
                ...(spend ? { spend } : {}),
              });
              const sent = await Promise.race([
                call.arrived.promise.then(() => true),
                result.then(() => false),
              ]);
              return { sent, result, finish: call.release.resolve };
            },
          });
        } finally {
          for (const call of pending.values()) call.release.resolve();
          finishSync.resolve();
          await queue.stop();
          await sync;
        }
      },
    );
  });
}

function generatedSchedule(seed: number) {
  let state = seed;
  return Array.from({ length: 9 }, (_, i) => {
    state = (state * 17 + 31) % 257;
    const maximum = 65 + (state % 80);
    return { account: i % 3, maximum, billed: state % (maximum + 1), order: state };
  });
}

for (const seed of [1, 21, 83]) {
  test(`queue keeps recorded plus outstanding maxima within the shared cap (schedule ${seed})`, async () => {
    await withMeteredQueue(async ({ send, recorded }) => {
      const schedule = generatedSchedule(seed);
      let booked = 0;
      for (let i = 0; i < schedule.length; i += 3) {
        let held = 0;
        const admitted: Array<{
          request: (typeof schedule)[number];
          call: Awaited<ReturnType<typeof send>>;
        }> = [];
        for (const request of schedule.slice(i, i + 3)) {
          const fits = booked + held + request.maximum <= cap;
          const call = await send(request.account, request.maximum, request.billed);
          expect((await recorded()) + held + (call.sent ? request.maximum : 0)).toBeLessThanOrEqual(
            cap,
          );
          expect(call.sent).toBe(fits);
          if (!fits) {
            expect((await call.result).outcome).toBe('rate_limited');
            continue;
          }
          held += request.maximum;
          admitted.push({ request, call });
        }
        for (const { request, call } of admitted.sort(
          (a, b) => a.request.order - b.request.order,
        )) {
          call.finish();
          expect((await call.result).outcome).toBe('ok');
          held -= request.maximum;
          booked += request.billed;
          expect(await recorded()).toBe(booked);
          expect((await recorded()) + held).toBeLessThanOrEqual(cap);
        }
        expect(held).toBe(0);
        const probe = await send(2, cap - booked, 0);
        expect(probe.sent).toBe(true);
        probe.finish();
        expect((await probe.result).outcome).toBe('ok');
        expect(await recorded()).toBe(booked);
      }
    });
  });
}

test('queue books exactly 300 across three accounts drawing on one bucket', async () => {
  await withMeteredQueue(async ({ send, recorded, units, freshnessDuringHold }) => {
    const rounds: boolean[][] = [];
    let freshness: string | undefined;
    let overflowSent: boolean | undefined;
    let overflowOutcome: string | undefined;
    for (let page = 0; page < 4; page += 1) {
      const calls = await Promise.all([0, 1, 2].map((account) => send(account, 100, 100)));
      rounds.push(calls.map(({ sent }) => sent));
      if (page === 0) {
        freshness = await freshnessDuringHold();
        const overflow = await send(0, 1, 1);
        overflow.finish();
        overflowSent = overflow.sent;
        overflowOutcome = (await overflow.result).outcome;
      }
      for (const call of calls) call.finish();
      const outcomes = await Promise.all(calls.map(async ({ result }) => (await result).outcome));
      expect(outcomes).toEqual(calls.map(({ sent }) => (sent ? 'ok' : 'rate_limited')));
    }
    expect({
      rounds,
      freshness,
      overflowSent,
      overflowOutcome,
      recorded: await recorded(),
      units: await units(),
    }).toEqual({
      rounds: [
        [true, true, true],
        [false, false, false],
        [false, false, false],
        [false, false, false],
      ],
      freshness: 'cap_reached',
      overflowSent: false,
      overflowOutcome: 'rate_limited',
      recorded: 300,
      units: 3,
    });
  });
});

const replyCases = [
  ['ok', 125, 17, 'ok'],
  ['body-too-large', 125, 125, 'item_bad'],
  ['throws', 125, 125, 'ok'],
  ['negative-units', 125, 125, 'ok'],
  ['fractional-cost', 125, 125, 'ok'],
  ['provider-error', 125, 0, 'item_bad'],
  ['no-answer', 125, 0, 'transient'],
  ['unbilled', 0, 0, 'ok'],
] as const;

for (const [ending, maximum, cost, outcome] of replyCases) {
  test(`queue books ${ending} at request end and releases the hold before sync ends`, async () => {
    await withMeteredQueue(async ({ send, recorded, units }) => {
      const call = await send(0, maximum, 17, ending);
      expect(call.sent).toBe(true);
      expect(await recorded()).toBe(0);
      call.finish();
      expect((await call.result).outcome).toBe(outcome);
      expect(await recorded()).toBe(cost);
      if (ending === 'ok') expect(await units()).toBe(1);
      const probe = await send(1, cap - cost, 0);
      expect(probe.sent).toBe(true);
      probe.finish();
      expect((await probe.result).outcome).toBe('ok');
      expect(await recorded()).toBe(cost);
    });
  });
}

test('queue rejects a metered request missing spend before sending', async () => {
  await withMeteredQueue(async ({ send, recorded }) => {
    const call = await send(0, undefined, 0);
    expect(call.sent).toBe(false);
    expect((await call.result).outcome).toBe('item_bad');
    expect(await recorded()).toBe(0);
  });
});
