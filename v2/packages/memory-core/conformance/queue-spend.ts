// Amendment 34. Exercise the queue's HTTP path with scripted transport and a real store.
import { setImmediate } from 'node:timers/promises';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import type {
  Connector,
  ConnectorContext,
  ConnectorHttpResponse,
  ConnectorRequestSpend,
  SourceDescriptor,
} from '../src/contracts/connector.ts';
import type { Store } from '../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import type { QueueStageHelpers } from './queue-stages.ts';

type Helpers = Pick<QueueStageHelpers, 'makeQueue' | 'buildDeps' | 'makeElevatedScope'> & {
  readonly makeOnAskDescriptor: (sourceId: string) => SourceDescriptor;
};

const origin = 'https://scripted.example.test';
const source = 'synthetic-metered';
const bucket = 'synthetic-shared-bucket';
const part = 'default';
const day = '2026-01-10';
const bodyCap = 32;

function dailySpending(store: Store) {
  return store.getDailySpending(bucket, day);
}

function price(maximum: number): ConnectorRequestSpend {
  return {
    max_cost_microusd: maximum,
    billed: (response) => ({ units: 2, cost_microusd: Number(response.bodyText) }),
  };
}

function request(ctx: ConnectorContext, id: string, spend?: ConnectorRequestSpend) {
  return ctx.http({ method: 'GET', url: `${origin}/${id}`, ...(spend ? { spend } : {}) });
}

type SyncScript = (ctx: ConnectorContext, store: Store) => Promise<void>;
type ProviderScript = (id: string, store: Store) => Response | Promise<Response>;

async function runMetered(
  helpers: Helpers,
  cap: number,
  scripts: readonly SyncScript[],
  provider: ProviderScript,
  unblock?: () => void,
) {
  return withTempDir('olympus-queue-spend-', async (dir) => {
    const harness = await helpers.makeQueue(dir);
    const { store } = harness;
    const originalFetch = globalThis.fetch;
    try {
      const byAccount = new Map<string, SyncScript>();
      for (const [index, script] of scripts.entries()) {
        const account = await store.upsertAccount({
          source,
          part,
          external_account_id: `account-${index}`,
          display_name: `Synthetic account ${index}`,
        });
        byAccount.set(account.id, script);
      }

      const calls: string[] = [];
      const transportErrors: string[] = [];
      globalThis.fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0]) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (url.origin !== origin) {
            transportErrors.push(url.origin);
            throw new Error('Unscripted provider origin');
          }
          const id = url.pathname.slice(1);
          calls.push(id);
          return provider(id, store);
        },
        { preconnect: () => {} },
      );

      const base = helpers.makeOnAskDescriptor(source);
      const connector: Connector = {
        descriptor: {
          ...base,
          http: { signed: [], open: [origin] },
          parts: [
            {
              partId: part,
              displayName: 'Metered part',
              recordKind: 'bookmark',
              freshness: { mode: 'on_ask' },
              costModel: {
                kind: 'metered',
                bucket,
                daily_cap_limit_name: 'PROVIDER_DAILY_CAP_MICROUSD',
              },
            },
          ],
        },
        async sync(ctx) {
          const script = byAccount.get(ctx.accountId);
          if (!script) fail('Unexpected account');
          await script(ctx, store);
          return { outcome: 'ok', items_emitted: 0 };
        },
      };
      const queue = harness.createQueue(
        helpers.buildDeps(harness, dir, {
          connectors: [connector],
          sortStage: {
            async sort() {
              return { verdicts: [], undecided: [] };
            },
          },
          elevatedScope: helpers.makeElevatedScope('conformance-queue-spend'),
          nowMs: () => Date.parse(day),
          limits: {
            ...DEFAULT_LIMITS,
            PROVIDER_DAILY_CAP_MICROUSD: cap,
            EXTRACT_MAX_FILE_BYTES: bodyCap,
            CONNECTOR_HTTP_MAX_RETRIES: 0,
          },
        }),
      );
      try {
        const reports = await Promise.all(
          [...byAccount.keys()].map((account_id) =>
            queue.requestFreshness({ account_id }, { force: true }),
          ),
        );
        expect(reports.flatMap((report) => report.sources.map((entry) => entry.outcome))).toEqual(
          scripts.map(() => 'synced'),
        );
        expect(transportErrors).toEqual([]);
        return { calls, ledger: await dailySpending(store) };
      } finally {
        unblock?.();
        await queue.stop();
      }
    } finally {
      globalThis.fetch = originalFetch;
      await harness.cleanup?.();
    }
  });
}

interface ScheduledRequest {
  readonly id: string;
  readonly maximum: number;
  readonly billed: number;
}

async function checkSchedule(
  helpers: Helpers,
  cap: number,
  schedule: readonly (readonly ScheduledRequest[])[],
) {
  const requests = schedule.flat();
  const byId = new Map(requests.map((entry) => [entry.id, entry]));
  const outcomes = new Map<string, ConnectorHttpResponse['outcome']>();
  const observedExposure: number[] = [];
  let outstanding = 0;
  let entered = 0;
  const allAccountsEntered = Promise.withResolvers<void>();

  const result = await runMetered(
    helpers,
    cap,
    schedule.map((entries) => async (ctx) => {
      entered += 1;
      if (entered === schedule.length) allAccountsEntered.resolve();
      await allAccountsEntered.promise;
      await Promise.all(
        entries.map(async ({ id, maximum }) => {
          outcomes.set(id, (await request(ctx, id, price(maximum))).outcome);
        }),
      );
    }),
    async (id, store) => {
      const entry = byId.get(id);
      if (!entry) fail(`Unscripted request ${id}`);

      // A wire request requires its full maximum until the provider answers. Observe
      // exposure at every send, with pending responses allowed to overlap.
      outstanding += entry.maximum;
      try {
        const recorded = (await dailySpending(store)).total_microusd;
        observedExposure.push(recorded + outstanding);
        await setImmediate();
        return new Response(String(entry.billed));
      } finally {
        outstanding -= entry.maximum;
      }
    },
    allAccountsEntered.resolve,
  );

  expect(outcomes.size).toBe(requests.length);
  const successful = requests.filter(({ id }) => outcomes.get(id) === 'ok');
  expect(successful.length).toBeGreaterThan(0);
  expect(result.calls.toSorted()).toEqual(successful.map(({ id }) => id).toSorted());
  for (const { id } of requests) {
    expect(['ok', 'rate_limited']).toContain(outcomes.get(id));
  }
  for (const exposure of observedExposure) {
    expect(exposure).toBeLessThanOrEqual(cap);
  }
  expect(result.ledger.total_microusd).toBeLessThanOrEqual(cap);
  expect(result.ledger.total_microusd).toBe(
    successful.reduce((total, entry) => total + entry.billed, 0),
  );
  expect(result.ledger.total_units).toBe(successful.length * 2);
  return result.ledger.total_microusd;
}

function generatedSchedule(seed: number) {
  let state = seed;
  const draw = (bound: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return (state >>> 16) % bound;
  };
  return Array.from({ length: 3 + draw(2) }, (_, account) =>
    Array.from({ length: 2 + draw(4) }, (_, index) => {
      const maximum = 20 + draw(81);
      return { id: `${account}-${index}`, maximum, billed: draw(maximum + 1) };
    }),
  );
}

interface Ending {
  readonly label: string;
  readonly answer: () => Response;
  readonly billed?: ConnectorRequestSpend['billed'];
  readonly booked: number;
  readonly units?: number;
  readonly ok?: true;
}

const maximum = 100;
const cap = maximum * 2;

export function registerQueueSpendConformance(helpers: Helpers): void {
  test('A34: three accounts share a 300 cap across four requests priced at 100 each', async () => {
    const fixed = (id: string) => ({ id, maximum, billed: maximum });
    const recorded = await checkSchedule(helpers, 300, [
      [fixed('a'), fixed('b')],
      [fixed('c')],
      [fixed('d')],
    ]);
    expect(recorded).toBe(300);
  });

  for (const seed of [34, 113, 413, 1227, 20261209]) {
    test(`A34: generated concurrent schedule ${seed} stays within the shared cap`, async () => {
      await checkSchedule(helpers, cap, generatedSchedule(seed));
    });
  }

  test('A34: an outstanding maximum blocks another send before the provider is called', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let blocked: ConnectorHttpResponse['outcome'] | undefined;
    let held: ConnectorHttpResponse['outcome'] | undefined;
    const result = await runMetered(
      helpers,
      cap,
      [
        async (ctx) => {
          const first = request(ctx, 'held', price(cap));
          try {
            await Promise.race([entered.promise, first]);
            blocked = (await request(ctx, 'blocked', price(1))).outcome;
          } finally {
            release.resolve();
            held = (await first).outcome;
          }
        },
      ],
      async (id) => {
        if (id === 'held') {
          entered.resolve();
          await release.promise;
        }
        return new Response('0');
      },
      release.resolve,
    );
    expect(held).toBe('ok');
    expect(blocked).toBe('rate_limited');
    expect(result.calls).toEqual(['held']);
    expect(result.ledger.total_microusd).toBe(0);
  });

  const settlementCases: readonly Ending[] = [
    { label: 'ok', answer: () => new Response('37'), booked: 37, units: 2, ok: true },
    {
      label: 'oversized success',
      answer: () => new Response('a'.repeat(bodyCap + 1)),
      billed: () => ({ cost_microusd: 0, units: 0 }),
      booked: maximum,
    },
    {
      label: 'throwing billed',
      answer: () => new Response('0'),
      billed: () => {
        throw new Error('Synthetic billing parse failure');
      },
      booked: maximum,
      ok: true,
    },
    {
      label: 'negative billed cost',
      answer: () => new Response('0'),
      billed: () => ({ cost_microusd: -1, units: 2 }),
      booked: maximum,
      ok: true,
    },
    {
      label: 'fractional billed units',
      answer: () => new Response('0'),
      billed: () => ({ cost_microusd: 37, units: 0.5 }),
      booked: maximum,
      ok: true,
    },
    {
      label: 'no answer',
      answer: () => {
        throw new TypeError('Synthetic disconnect');
      },
      booked: 0,
    },
    {
      label: 'provider error status',
      answer: () => new Response('0', { status: 400 }),
      booked: 0,
    },
  ];

  for (const ending of settlementCases) {
    test(`A34: ${ending.label} books ${ending.booked} and releases the hold before the next request`, async () => {
      let outcome: ConnectorHttpResponse['outcome'] | undefined;
      let probe: ConnectorHttpResponse['outcome'] | undefined;
      let booked: Awaited<ReturnType<typeof dailySpending>> | undefined;
      let ledgerRows: number | undefined;
      let billedCalls = 0;

      const result = await runMetered(
        helpers,
        cap,
        [
          async (ctx, store) => {
            const response = await request(ctx, 'ending', {
              max_cost_microusd: maximum,
              billed: (answer) => {
                billedCalls += 1;
                return (ending.billed ?? price(maximum).billed!)(answer);
              },
            });
            outcome = response.outcome;
            booked = await dailySpending(store);
            ledgerRows = (await store.listSpending({ bucket, day_utc: day })).length;
            // The whole unspent balance must be available within the same sync.
            probe = (await request(ctx, 'probe', price(cap - ending.booked))).outcome;
          },
        ],
        (id) => (id === 'ending' ? ending.answer() : new Response('0')),
      );

      expect(outcome === 'ok').toBe(ending.ok ?? false);
      expect(billedCalls).toBe(ending.ok ? 1 : 0);
      expect(booked?.total_microusd).toBe(ending.booked);
      expect(ledgerRows).toBe(ending.booked > 0 ? 1 : 0);
      if (ending.units !== undefined) expect(booked?.total_units).toBe(ending.units);
      expect(probe).toBe('ok');
      expect(result.calls).toEqual(['ending', 'probe']);
      expect(result.ledger.total_microusd).toBe(ending.booked);
    });
  }

  test('A34: missing spend or missing billed for a positive maximum is item_bad at admission', async () => {
    const outcomes: ConnectorHttpResponse['outcome'][] = [];
    const result = await runMetered(
      helpers,
      cap,
      [
        async (ctx) => {
          outcomes.push((await request(ctx, 'no-spend')).outcome);
          outcomes.push((await request(ctx, 'no-billed', { max_cost_microusd: maximum })).outcome);
        },
      ],
      () => new Response('0'),
    );
    expect(outcomes).toEqual(['item_bad', 'item_bad']);
    expect(result.calls).toEqual([]);
    expect(result.ledger.total_microusd).toBe(0);
  });
}
