// Class test doors: loadModelsRegistry reads the on-disk fixture; ModelRouter.run drives providers.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_LIMITS, ModelCallError, type ModelSpendLedger } from '@olympus/memory-core';
import { afterEach, expect, test, withTempDir } from '../../../testkit.ts';
import {
  createModelRouter,
  createServerProvider,
  createTinfoilProvider,
  createVeniceProvider,
  loadModelsRegistry,
  parseModelsYaml,
} from '../src/index.ts';
import {
  defaultOpenAIHandler,
  makeSyntheticPcmWav,
  startFakeModelServer,
  type FakeModelServer,
  type FakeRouteHandler,
} from './helpers.ts';

const millisecondsPerSecond = 1_000;
const tokensPerPricingUnit = 1_000_000;
const preparedSamplesPerSecond = 16_000;
const limits = {
  ...DEFAULT_LIMITS,
  MODEL_CONNECT_TIMEOUT_MS: DEFAULT_LIMITS.MODEL_CONNECT_TIMEOUT_MS * 0.1,
  MODEL_STREAM_STALL_MS: DEFAULT_LIMITS.MODEL_STREAM_STALL_MS / millisecondsPerSecond,
};
const answerInput = {
  question: 'Where is the sample?',
  system_prompt: 'Use evidence',
  evidence: [],
};
const bucket = 'test-daily-bucket';
const ownerServerYaml = `
  owner-server:
    provider: server
    provider_model_id: fixture-server
    trust_kind: provider_promise
    context_window: ${DEFAULT_LIMITS.ANSWER_CONTEXT_RESERVE_TOKENS * 2}
    capabilities: { vision: true }
`;
const attestedModelsYaml = `
  sealed-chat:
    provider: tinfoil
    provider_model_id: fixture-chat
    trust_kind: sealed_hardware
    context_window: ${DEFAULT_LIMITS.ANSWER_CONTEXT_RESERVE_TOKENS * 2}
    quirks:
      pricing_microusd_per_1m_in: ${tokensPerPricingUnit}
      pricing_microusd_per_1m_out: ${tokensPerPricingUnit}
  sealed-decisions:
    provider: tinfoil
    provider_model_id: fixture-decisions
    trust_kind: sealed_hardware
    capabilities: { structured_output: true }
    quirks:
      tinfoil_endpoint: decisions
      max_batch_items: 1
      pricing_microusd_per_1m_in: ${tokensPerPricingUnit}
      pricing_microusd_per_1m_out: 0
`;

const servers: FakeModelServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function listen(handler?: FakeRouteHandler): Promise<FakeModelServer> {
  const server = await startFakeModelServer(handler);
  servers.push(server);
  return server;
}

function contentRequests(server: FakeModelServer) {
  return server.requests.filter((request) => request.method !== 'GET' && request.method !== 'HEAD');
}

function attestedProvider(server: FakeModelServer) {
  const base = new URL(server.baseUrl);
  return createTinfoilProvider({
    apiKey: 'fixture-key',
    limits,
    clientFactory: () => ({
      async ready() {},
      fetch: (path, init) => {
        const request = new URL(String(path), base);
        const loopback = new URL(base);
        loopback.pathname = request.pathname;
        loopback.search = request.search;
        return fetch(loopback, init);
      },
    }),
  });
}

function spendRecorder() {
  type SpendRow = Parameters<ModelSpendLedger['recordSpend']>[0];
  const rows: SpendRow[] = [];
  const events: string[] = [];
  const spending: ModelSpendLedger = {
    async checkDailyCap(checkedBucket) {
      events.push(`check:${checkedBucket}`);
      const spent = rows.reduce((total, row) => total + row.cost_microusd, 0);
      const cap = limits.PROVIDER_DAILY_CAP_MICROUSD;
      return {
        allowed: spent < cap,
        bucket: checkedBucket,
        spent_microusd: spent,
        cap_microusd: cap,
      };
    },
    async recordSpend(row) {
      events.push(`record:${row.bucket}`);
      rows.push(row);
    },
  };
  return { spending, rows, events };
}

function failure(error: unknown): ModelCallError {
  if (!(error instanceof ModelCallError)) throw error;
  return error;
}

test('must-hold: fail over only before content is sent', async () => {
  const outcomes = [];
  for (const scenario of ['dropped content', 'silent preflight', 'abort on last preflight']) {
    const controller = new AbortController();
    const cancelling = scenario === 'abort on last preflight';
    const chain = cancelling ? '[owner-server]' : '[owner-server, sealed-chat]';
    const registry = parseModelsYaml(`
models:${ownerServerYaml}${attestedModelsYaml}
jobs: { answer: ${chain} }
`);
    const primary = await listen((request, response, socketRequest) => {
      if (cancelling) {
        controller.abort();
        socketRequest.socket.destroy();
        return;
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (scenario === 'silent preflight') return;
        response.writeHead(503);
        response.end();
        return;
      }
      if (scenario === 'dropped content') {
        socketRequest.socket.destroy();
        return;
      }
      defaultOpenAIHandler(request, response);
    });
    const backup = await listen(defaultOpenAIHandler);
    const router = createModelRouter({
      registry,
      providers: [
        createServerProvider({ baseUrl: primary.baseUrl, limits, apiKey: 'fixture-key' }),
        attestedProvider(backup),
      ],
      spending: spendRecorder().spending,
      limits,
    });
    const result = await router
      .run('answer', answerInput, { signal: controller.signal })
      .catch(failure);
    outcomes.push({
      scenario,
      result: result instanceof ModelCallError ? result.kind : result.model_short_name,
      retryable: result instanceof ModelCallError ? result.retryable : undefined,
      ownerSent: contentRequests(primary).length > 0,
      ownerProbed: primary.requests.some((request) => !request.body),
      backupSent: contentRequests(backup).length > 0,
    });
  }
  expect(outcomes).toEqual([
    {
      scenario: 'dropped content',
      result: 'provider_error',
      retryable: true,
      ownerSent: true,
      ownerProbed: true,
      backupSent: false,
    },
    {
      scenario: 'silent preflight',
      result: 'sealed-chat',
      retryable: undefined,
      ownerSent: false,
      ownerProbed: true,
      backupSent: true,
    },
    {
      scenario: 'abort on last preflight',
      result: 'cancelled',
      retryable: false,
      ownerSent: false,
      ownerProbed: true,
      backupSent: false,
    },
  ]);
});

test('must-hold: Venice trust comes from the model list', async () => {
  await withTempDir('models-trust-', async (dir) => {
    const shipped = await loadModelsRegistry();
    const entry = Object.values(shipped.models).find(
      (model) => model.provider === 'venice' && model.context_window !== undefined,
    );
    if (!entry) throw new Error('Expected a Venice entry in the shipped catalog');
    const modelId = 'overridden-model';
    await writeFile(
      join(dir, 'models.yaml'),
      `
models:
  ${entry.short_name}: { provider_model_id: ${modelId} }${ownerServerYaml}
jobs:
  answer: [${entry.short_name}, owner-server]
`,
    );
    const registry = await loadModelsRegistry({ dataDir: dir });
    const outcomes = [];
    for (const scenario of ['anonymized', 'list unreachable']) {
      const venice = await listen((request, response, rawRequest) => {
        if (new URL(request.url, 'http://127.0.0.1').pathname === '/v1/models') {
          if (scenario === 'list unreachable') {
            rawRequest.socket.destroy();
            return;
          }
          response.setHeader('content-type', 'application/json');
          response.end(
            JSON.stringify({
              data: [
                { id: 'other-model', type: 'text', model_spec: { privacy: 'private' } },
                { id: modelId, type: 'text', model_spec: { privacy: 'anonymized' } },
              ],
            }),
          );
          return;
        }
        defaultOpenAIHandler(request, response);
      });
      const backup = await listen(defaultOpenAIHandler);
      const router = createModelRouter({
        registry,
        providers: [
          createVeniceProvider({ baseUrl: venice.baseUrl, apiKey: 'fixture-key', limits }),
          createServerProvider({ baseUrl: backup.baseUrl, apiKey: 'fixture-key', limits }),
        ],
        spending: spendRecorder().spending,
        limits,
      });
      const result = await router.run('answer', answerInput).catch(failure);
      outcomes.push({
        scenario,
        listRequested: venice.requests.some((request) => request.url.startsWith('/v1/models')),
        veniceSent: contentRequests(venice).length > 0,
        stoppedOnMismatch:
          scenario !== 'anonymized' ||
          (result instanceof ModelCallError &&
            result.kind !== 'unavailable' &&
            /anonymized/i.test(result.message) &&
            contentRequests(backup).length === 0),
      });
    }
    expect(outcomes).toEqual([
      { scenario: 'anonymized', listRequested: true, veniceSent: false, stoppedOnMismatch: true },
      {
        scenario: 'list unreachable',
        listRequested: true,
        veniceSent: false,
        stoppedOnMismatch: true,
      },
    ]);
  });
});

test('must-hold: each billed request leaves one spend row', async () => {
  const registry = parseModelsYaml(`
models:${attestedModelsYaml}
jobs: { answer: [sealed-chat], sort: [sealed-decisions] }
`);
  const outcomes = [];
  for (const scenario of ['success', 'bad body', 'second batch fails', 'abort', 'socket drop']) {
    const controller = new AbortController();
    const { spending, rows, events } = spendRecorder();
    let sent = 0;
    const server = await listen((request, response, rawRequest) => {
      if (request.method !== 'POST') {
        defaultOpenAIHandler(request, response);
        return;
      }
      sent += 1;
      events.push('sent');
      if (scenario === 'socket drop') {
        rawRequest.socket.destroy();
        return;
      }
      if (scenario === 'abort') {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
        return;
      }
      if (scenario === 'second batch fails' && sent === 2) {
        response.writeHead(502);
        response.end('upstream error');
        return;
      }
      if (scenario === 'bad body') {
        response.setHeader('content-type', 'application/json');
        response.end('{');
        return;
      }
      if (scenario === 'success') {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            choices: [{ message: { content: 'fixture answer' } }],
            usage: { prompt_tokens: 2, completion_tokens: 1 },
          }),
        );
        return;
      }
      defaultOpenAIHandler(request, response);
    });
    const router = createModelRouter({
      registry,
      providers: [attestedProvider(server)],
      spending,
      spendBucket: bucket,
      limits,
    });
    const result = await (scenario === 'second batch fails'
      ? router.run('sort', {
          policy_prompt: 'Classify these fixtures',
          items: ['first', 'second', 'third'].map((id) => ({
            item_id: id,
            window_index: 0,
            text: `Fixture ${id}`,
          })),
        })
      : router.run('answer', answerInput, {
          signal: controller.signal,
          onProgress: () => {
            if (scenario === 'abort' && sent > 0) controller.abort();
          },
        })
    ).catch(failure);
    outcomes.push({
      scenario,
      ending: result instanceof ModelCallError ? result.kind : 'success',
      sent,
      rows: rows.length,
      // Third step ruling 5: error HTTP status (502 on batch 2) records a row of zero; other sent requests record > 0.
      allPositive:
        scenario === 'second batch fails'
          ? rows.length === 2 && rows[0]!.cost_microusd > 0 && rows[1]!.cost_microusd === 0
          : rows.every((row) => row.cost_microusd > 0),
      usagePriced: scenario !== 'success' || rows[0]?.cost_microusd === 2 + 1,
      sumReported:
        result.spend?.cost_microusd === rows.reduce((n, row) => n + row.cost_microusd, 0),
      checkedAndRecordedEach:
        events.join('|') ===
        Array.from({ length: sent }, () => `check:${bucket}|sent|record:${bucket}`).join('|'),
    });
  }
  const expectedOutcomes = [
    { scenario: 'success', ending: 'success', sent: 1 },
    { scenario: 'bad body', ending: 'bad_output', sent: 1 },
    { scenario: 'second batch fails', ending: 'provider_error', sent: 2 },
    { scenario: 'abort', ending: 'cancelled', sent: 1 },
    { scenario: 'socket drop', ending: 'provider_error', sent: 1 },
  ].map((expected) => ({
    ...expected,
    rows: expected.sent,
    allPositive: true,
    usagePriced: true,
    sumReported: true,
    checkedAndRecordedEach: true,
  }));
  expect(outcomes).toEqual(expectedOutcomes);
});

test('must-hold: the loader refuses answer on an embed-only runner', async () => {
  await withTempDir('models-loader-', async (dir) => {
    const yaml = `
models:
  embed-only:
    provider: local
    provider_model_id: fixture-embedder
    trust_kind: local
    context_window: ${DEFAULT_LIMITS.ANSWER_CONTEXT_RESERVE_TOKENS * 2}
    capabilities: { image_embed: true }
    quirks: { runner: embed-stdio }
jobs: { answer: [embed-only] }
`;
    const path = join(dir, 'models.yaml');
    await writeFile(path, yaml);
    const reason = /(?=.*embed-only)(?=.*answer).*(runner|support|implement|only embed)/i;
    await expect(loadModelsRegistry({ defaultFilePath: path })).rejects.toThrow(reason);
  });
});

test('must-hold: media requests omit metadata and honor audio and stream rules', async () => {
  await withTempDir('models-media-', async (dir) => {
    const filename = 'PLANTED-filename';
    const title = 'PLANTED-title';
    const wav = join(dir, `${filename}.wav`);
    const png = join(dir, `${filename}.png`);
    const oversized = join(dir, 'over-limit.wav');
    await writeFile(wav, makeSyntheticPcmWav(1, preparedSamplesPerSecond));
    await writeFile(
      png,
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEA' +
          'X+XDSwAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    await writeFile(
      oversized,
      makeSyntheticPcmWav(limits.AUDIO_CHUNK_MAX_SECONDS + 1, preparedSamplesPerSecond),
    );
    const server = await listen(async (request, response) => {
      if (request.url === '/v1/chat/completions') {
        await delay(limits.MODEL_STREAM_STALL_MS * 2);
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ choices: [{ message: { content: 'visible text' } }] }));
        return;
      }
      defaultOpenAIHandler(request, response);
    });
    const registry = parseModelsYaml(`
models:${ownerServerYaml}
jobs: { transcribe: [owner-server], see: [owner-server] }
`);
    const router = createModelRouter({
      registry,
      providers: [createServerProvider({ baseUrl: server.baseUrl, apiKey: 'fixture-key', limits })],
      limits,
    });
    const audio = { audio_path: wav, mime_type: 'audio/wav', title };
    const image = { image_path: png, mime_type: 'image/png', prompt: title, title };
    const transcription = await router.run('transcribe', audio);
    const vision = await router.run('see', image).catch(failure);
    const mediaRequests = contentRequests(server);
    const countBeforeOversized = mediaRequests.length;
    const tooLong = await router
      .run('transcribe', {
        audio_path: oversized,
        mime_type: 'audio/wav',
      })
      .catch(failure);
    expect({
      transcript: transcription.output.text,
      imageText: vision instanceof ModelCallError ? vision.kind : vision.output.text,
      mediaRequests: mediaRequests.length,
      leakedMetadata: mediaRequests
        .filter(({ body }) => body.includes(filename) || body.includes(title))
        .map(({ url }) => url),
      oversizedRefused: tooLong instanceof ModelCallError && /audio|wav/i.test(tooLong.message),
      oversizedRequests: contentRequests(server).length - countBeforeOversized,
    }).toEqual({
      transcript: 'Synthetic audio transcript.',
      imageText: 'visible text',
      mediaRequests: 2,
      leakedMetadata: [],
      oversizedRefused: true,
      oversizedRequests: 0,
    });
  });
});
