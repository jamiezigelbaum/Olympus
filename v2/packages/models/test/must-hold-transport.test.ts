import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_LIMITS, ModelCallError, type ModelSpendLedger } from '@olympus/memory-core';
import { afterEach, expect, test } from '../../../testkit.ts';
import {
  createModelRouter,
  createServerProvider,
  createTinfoilProvider,
  createVeniceProvider,
  parseModelsYaml,
} from '../src/index.ts';
import {
  defaultOpenAIHandler,
  startFakeModelServer,
  type FakeModelServer,
  type FakeRouteHandler,
} from './helpers.ts';

const millisecondsPerSecond = 1_000;
const limits = {
  ...DEFAULT_LIMITS,
  MODEL_FIRST_BYTE_STALL_MS: DEFAULT_LIMITS.MODEL_FIRST_BYTE_STALL_MS / millisecondsPerSecond,
  MODEL_STREAM_STALL_MS: (2 * DEFAULT_LIMITS.MODEL_STREAM_STALL_MS) / millisecondsPerSecond,
};
const pricePerCall = 1;
const cappedLimits = { ...limits, PROVIDER_DAILY_CAP_MICROUSD: 2 * pricePerCall };
const bucket = 'shared-fixture-bucket';
const fixtureKey = 'fixture-key';
const answer = { question: 'Where is the fixture?', system_prompt: 'Use evidence', evidence: [] };
const sort = {
  policy_prompt: 'Classify the fixture',
  items: [{ item_id: 'sample', window_index: 0, text: 'Fixture content' }],
};
const vision = {
  image_bytes: Uint8Array.of(1, 2),
  mime_type: 'image/png',
  prompt: 'Describe the fixture',
};
const fixtureText = 'Fixture response';
const jsonReply = JSON.stringify({ choices: [{ message: { content: fixtureText } }] });
const contextWindow = DEFAULT_LIMITS.ANSWER_CONTEXT_RESERVE_TOKENS * 2;
const modelList = (privacy: string) =>
  JSON.stringify({
    data: [{ id: 'fake-model', type: 'text', model_spec: { privacy } }],
  });

const modelsYaml = `
models:
  own-chat:
    provider: server
    provider_model_id: fake-model
    trust_kind: provider_promise
    context_window: ${contextWindow}
    capabilities: { vision: true }
  listed-chat:
    provider: venice
    provider_model_id: fake-model
    trust_kind: provider_promise
    context_window: ${contextWindow}
    quirks: { pricing_microusd_per_call: ${pricePerCall} }
  sealed-sort:
    provider: tinfoil
    provider_model_id: fixture-sort
    trust_kind: sealed_hardware
    capabilities: { structured_output: true }
    quirks: { tinfoil_endpoint: decisions, pricing_microusd_per_call: ${pricePerCall} }
`;

const servers: FakeModelServer[] = [];
const sockets = new Set<Socket>();

async function listen(handler: FakeRouteHandler = defaultOpenAIHandler) {
  const server = await startFakeModelServer((req, res, raw) => {
    sockets.add(raw.socket);
    return handler(req, res, raw);
  });
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function posts(server: FakeModelServer) {
  return server.requests.filter((req) => req.method === 'POST');
}

function listRequests(server: FakeModelServer) {
  return server.requests.filter((req) => req.method === 'GET' && req.url.startsWith('/v1/models'));
}

function ownProvider(server: FakeModelServer) {
  return createServerProvider({ baseUrl: server.baseUrl, limits });
}

function listedProvider(server: FakeModelServer) {
  return createVeniceProvider({ baseUrl: server.baseUrl, apiKey: fixtureKey, limits });
}

function sealedProvider(server: FakeModelServer) {
  return createTinfoilProvider({
    apiKey: fixtureKey,
    limits,
    clientFactory: () => ({
      async ready() {},
      fetch: (url, init) => {
        const loopback = new URL(server.baseUrl);
        const request = new URL(String(url), loopback);
        loopback.pathname = request.pathname;
        loopback.search = request.search;
        return fetch(loopback, init);
      },
    }),
  });
}

function typedError(error: unknown): ModelCallError {
  if (error instanceof ModelCallError) return error;
  throw error;
}

type SpendRow = Parameters<ModelSpendLedger['recordSpend']>[0];

function ledgerFixture(cap: number = DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD) {
  const rows: SpendRow[] = [];
  const ledger: ModelSpendLedger = {
    async checkDailyCap(bucket, dayUtc) {
      const spent = rows
        .filter((row) => row.bucket === bucket && row.day_utc === dayUtc)
        .reduce((sum, row) => sum + row.cost_microusd, 0);
      return { allowed: spent < cap, bucket, spent_microusd: spent, cap_microusd: cap };
    },
    async recordSpend(row) {
      rows.push(row);
    },
  };
  return { ledger, rows };
}

function listedRouter(server: FakeModelServer, spending: ModelSpendLedger, now?: () => number) {
  return createModelRouter({
    registry: parseModelsYaml(`${modelsYaml}\njobs: { answer: [listed-chat] }`),
    providers: [listedProvider(server)],
    limits,
    spending,
    spendBucket: bucket,
    now,
  });
}

test('must-hold: preflight headers prevent failover after a reset', async () => {
  let resetNextList = true;
  const primary = await listen(async (req, res, raw) => {
    if (req.method === 'GET' && resetNextList) {
      resetNextList = false;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":[');
      await delay(limits.MODEL_STREAM_STALL_MS);
      raw.socket.destroy();
      return;
    }
    defaultOpenAIHandler(req, res);
  });
  const backup = await listen();
  const router = createModelRouter({
    registry: parseModelsYaml(`${modelsYaml}\njobs: { answer: [listed-chat, own-chat] }`),
    providers: [listedProvider(primary), ownProvider(backup)],
    spending: ledgerFixture().ledger,
    limits,
  });

  const first = await router.run('answer', answer).catch(typedError);
  const retry = await router.run('answer', answer).catch(typedError);
  expect({
    kind: first instanceof ModelCallError ? first.kind : first.model_short_name,
    retryable: first instanceof ModelCallError && first.retryable,
    preflights: listRequests(primary).length,
    primaryPosts: posts(primary).length,
    backupRequests: backup.requests.length,
    retriedOn: retry instanceof ModelCallError ? retry.kind : retry.model_short_name,
  }).toEqual({
    kind: 'provider_error',
    retryable: true,
    preflights: 2,
    primaryPosts: 1,
    backupRequests: 0,
    retriedOn: 'listed-chat',
  });
});

test('must-hold: Venice trust proof expires', async () => {
  let privacy = 'private';
  const server = await listen((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(modelList(privacy));
      return;
    }
    defaultOpenAIHandler(req, res);
  });
  const start = Date.parse('2026-01-01T00:00:00Z');
  let now = start;
  const router = listedRouter(server, ledgerFixture().ledger, () => now);
  expect((await router.run('answer', answer)).model_short_name).toBe('listed-chat');

  privacy = 'anonymized';
  now = start + limits.MODEL_TRUST_RECHECK_MS - 1;
  expect((await router.run('answer', answer)).model_short_name).toBe('listed-chat');
  expect(listRequests(server)).toHaveLength(1);

  now = start + limits.MODEL_TRUST_RECHECK_MS + 1;
  const expired = await router.run('answer', answer).catch(typedError);
  expect(listRequests(server)).toHaveLength(2);
  expect(posts(server)).toHaveLength(2);
  if (!(expired instanceof ModelCallError)) throw new Error('Expired trust allowed a content post');
  expect(expired.kind).toBe('provider_error');
  expect(expired.message).toMatch(/anonymized/i);
});

async function expectConcurrentCap(useTwoProviders: boolean) {
  const callsAtOnce = 10; // Number of callers in the concurrency fixture.
  const { promise: releaseReplies, resolve: release } = Promise.withResolvers<void>();
  let observed = 0;
  function observe() {
    observed += 1;
    if (observed === callsAtOnce) release();
  }
  const handler: FakeRouteHandler = async (req, res) => {
    if (req.method === 'POST') {
      observe();
      await releaseReplies;
    }
    defaultOpenAIHandler(req, res);
  };
  const primary = await listen(handler);
  const other = useTwoProviders ? await listen(handler) : undefined;
  const { ledger, rows } = ledgerFixture(cappedLimits.PROVIDER_DAILY_CAP_MICROUSD);
  const router = createModelRouter({
    registry: parseModelsYaml(`
${modelsYaml}
jobs: { answer: [listed-chat], sort: [sealed-sort] }
`),
    providers: other ? [listedProvider(primary), sealedProvider(other)] : [listedProvider(primary)],
    limits: cappedLimits,
    spending: ledger,
    spendBucket: bucket,
  });
  // Release only after each request has arrived or been refused. The watchdog is for teardown.
  const signal = AbortSignal.timeout(limits.MODEL_FIRST_BYTE_STALL_MS * 2);
  signal.addEventListener('abort', () => release(), { once: true });
  const results = await Promise.all(
    Array.from({ length: callsAtOnce }, (_, index) => {
      const call =
        useTwoProviders && index % 2 === 1
          ? router.run('sort', sort, { signal })
          : router.run('answer', answer, { signal });
      return call.then(
        (result) => result.model_short_name,
        (error: unknown) => {
          observe();
          return typedError(error).kind;
        },
      );
    }),
  );
  const posted = posts(primary).length + (other ? posts(other).length : 0);
  expect(posted).toBe(2);
  expect(results.filter((result) => result === 'cap_reached')).toHaveLength(callsAtOnce - 2);
  expect(rows.map((row) => [row.bucket, row.cost_microusd])).toEqual([
    [bucket, pricePerCall],
    [bucket, pricePerCall],
  ]);
}

test('must-hold: concurrent requests reserve the spend cap', async () => {
  await expectConcurrentCap(false);
});

test('must-hold: two providers share spend reservations', async () => {
  await expectConcurrentCap(true);
});

test('must-hold: a failed spend write is retried before the next send', async () => {
  const events: string[] = [];
  const admissionDay = '2026-01-01';
  const nextDay = '2026-01-02';
  let now = Date.parse(`${admissionDay}T00:00:00Z`);
  const server = await listen((req, res) => {
    if (req.method === 'POST') {
      events.push('sent');
      now = Date.parse(`${nextDay}T00:00:00Z`);
    }
    defaultOpenAIHandler(req, res);
  });
  const { ledger, rows } = ledgerFixture();
  let failNextWrite = true;
  const router = listedRouter(
    server,
    {
      ...ledger,
      async recordSpend(row) {
        if (failNextWrite) {
          failNextWrite = false;
          events.push('write failed');
          throw new Error('fixture ledger unavailable');
        }
        events.push('recorded');
        await ledger.recordSpend(row);
      },
    },
    () => now,
  );

  const first = await router.run('answer', answer).catch(typedError);
  expect(first.spend?.cost_microusd).toBe(pricePerCall);
  expect('output' in first).toBe(true);
  await router.run('answer', answer);
  expect(events).toEqual(['sent', 'write failed', 'recorded', 'sent', 'recorded']);
  expect(rows.map((row) => row.day_utc)).toEqual([admissionDay, nextDay]);
});

test('must-hold: unwritten spend blocks the next send', async () => {
  const server = await listen();
  const { ledger } = ledgerFixture();
  let writeAttempts = 0;
  const router = listedRouter(server, {
    ...ledger,
    async recordSpend() {
      writeAttempts += 1;
      throw new Error('fixture ledger unavailable');
    },
  });

  const first = await router.run('answer', answer).catch(typedError);
  const next = await router.run('answer', answer).catch(typedError);
  expect(posts(server)).toHaveLength(1);
  expect(first.spend?.cost_microusd).toBe(pricePerCall);
  expect('output' in first).toBe(true);
  expect(writeAttempts).toBe(2);
  if (!(next instanceof ModelCallError)) throw new Error('Unwritten spend allowed another post');
  expect(next.kind).toBe('provider_error');
  expect(next.retryable).toBe(true);
  expect(next.message).toMatch(/spend.*record|record.*spend/i);
});

async function expectStallWithoutFailover(sendPartialBody: boolean) {
  const primary = await listen((req, res) => {
    if (req.method !== 'POST') {
      defaultOpenAIHandler(req, res);
      return;
    }
    if (sendPartialBody) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write(jsonReply.slice(0, jsonReply.length / 2));
    }
  });
  const backup = await listen();
  const router = createModelRouter({
    registry: parseModelsYaml(`${modelsYaml}\njobs: { answer: [own-chat, listed-chat] }`),
    providers: [ownProvider(primary), listedProvider(backup)],
    limits,
    spending: ledgerFixture().ledger,
  });
  // The watchdog bounds the run on code that never detects silence.
  const signal = AbortSignal.timeout(limits.MODEL_FIRST_BYTE_STALL_MS * 2);
  const failure = await router.run('answer', answer, { signal }).catch(typedError);
  expect(posts(primary)).toHaveLength(1);
  expect(backup.requests).toHaveLength(0);
  if (!(failure instanceof ModelCallError)) throw new Error('Silent request returned success');
  expect(failure.kind).toBe('stalled');
  expect(failure.retryable).toBe(true);
  const wait = sendPartialBody ? limits.MODEL_STREAM_STALL_MS : limits.MODEL_FIRST_BYTE_STALL_MS;
  expect(failure.message).toContain(String(wait));
  const phase = sendPartialBody ? /body|stream|between bytes/i : /first[ -]byte/i;
  expect(failure.message).toMatch(phase);
}

test('must-hold: silence before the first byte stalls without failover', async () => {
  await expectStallWithoutFailover(false);
});

test('must-hold: a slow first byte succeeds for a JSON vision reply', async () => {
  const server = await listen(async (req, res) => {
    if (req.method !== 'POST') {
      defaultOpenAIHandler(req, res);
      return;
    }
    await delay(limits.MODEL_STREAM_STALL_MS * 2);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(jsonReply);
  });
  const router = createModelRouter({
    registry: parseModelsYaml(`${modelsYaml}\njobs: { see: [own-chat] }`),
    providers: [ownProvider(server)],
    limits,
  });

  const result = await router.run('see', vision);
  expect(result.output.text).toBe(fixtureText);
  expect(posts(server)).toHaveLength(1);
});

test('must-hold: silence after a partial JSON body stalls without failover', async () => {
  await expectStallWithoutFailover(true);
});

test('must-hold: bytes keep a stream alive past both stall windows', async () => {
  const interval = limits.MODEL_STREAM_STALL_MS / 2;
  const totalWindows = limits.MODEL_FIRST_BYTE_STALL_MS + limits.MODEL_STREAM_STALL_MS;
  const bytesToSend = Math.ceil(totalWindows / interval) + 2;
  const server = await listen(async (req, res) => {
    if (req.method !== 'POST') {
      defaultOpenAIHandler(req, res);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(':');
    // Keep an SSE comment incomplete so bytes arrive without complete events or tokens.
    for (let byte = 0; byte < bytesToSend; byte += 1) {
      await delay(interval);
      if (res.destroyed) return;
      res.write(' ');
    }
    const event = JSON.stringify({ choices: [{ delta: { content: fixtureText } }] });
    res.end(`\n\ndata: ${event}\n\ndata: [DONE]\n\n`);
  });
  const router = createModelRouter({
    registry: parseModelsYaml(`${modelsYaml}\njobs: { answer: [own-chat] }`),
    providers: [ownProvider(server)],
    limits,
  });

  const result = await router.run('answer', answer);
  expect(result.output.text).toBe(fixtureText);
  expect(posts(server)).toHaveLength(1);
});
