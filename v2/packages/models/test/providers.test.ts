// Provider conformance suite (L0) + strict sort, audio chunking, ModelCallError wrapping, and adapter security checks.

import { existsSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AttestationError } from 'tinfoil';
import { runModelProviderConformance } from '@olympus/memory-core/conformance/model-provider';
import { DEFAULT_LIMITS, isModelCallError, LEVEL_PRIVATE, type Limits, type ModelJob, type ModelSpec } from '@olympus/memory-core';
import { afterAll, beforeAll, describe, expect, makeTempDir, test, type TempDirHandle } from '../../../testkit.ts';
import {
  createLocalProvider,
  createServerProvider,
  createTinfoilProvider,
  createVeniceProvider,
  LocalRunnerSupervisor,
  TRUST_LABELS,
} from '../src/index.ts';
import { makeSyntheticPcmWav, startFakeModelServer, writeFakeEmbedHelperScript, type FakeModelServer } from './helpers.ts';

let fakeServer: FakeModelServer;
let tempDir: TempDirHandle;
let embedHelperScript: string;
let supervisor: LocalRunnerSupervisor;
const createdConformanceFixtures: string[] = [];

function specFor(provider: string, job: ModelJob): ModelSpec {
  if (provider === 'local' && job === 'embed') {
    return {
      short_name: 'local-test-embed',
      provider: 'local',
      provider_model_id: 'embeddinggemma-2-litert-24d962e',
      trust_kind: 'local',
      trust_label: TRUST_LABELS.local,
      context_window: 2048,
      capabilities: { image_embed: true },
      min_ram_gb: 0,
      quirks: { runner: 'embed-stdio' },
    };
  }
  const trustKind =
    provider === 'local' ? 'local' : provider === 'tinfoil' ? 'sealed_hardware' : 'provider_promise';
  const quirks: Record<string, unknown> =
    provider === 'venice'
      ? { venice_mode: 'private', disable_thinking: true, pricing_microusd_per_1m_in: 130_000, pricing_microusd_per_1m_out: 260_000 }
      : provider === 'tinfoil'
        ? { pricing_microusd_per_1m_in: 600_000, pricing_microusd_per_1m_out: 1_450_000 }
        : {};
  return {
    short_name: `${provider}-test-${job}`,
    provider,
    provider_model_id: 'fake-model',
    trust_kind: trustKind,
    trust_label: TRUST_LABELS[trustKind],
    context_window: 32768,
    capabilities: { vision: true, structured_output: true },
    quirks,
  };
}

beforeAll(async () => {
  for (const [p, bytes] of [
    ['/tmp/synthetic.wav', makeSyntheticPcmWav(1)],
    ['/tmp/synthetic.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
  ] as const) {
    if (!existsSync(p)) {
      await writeFile(p, bytes);
      createdConformanceFixtures.push(p);
    }
  }
  fakeServer = await startFakeModelServer();
  tempDir = await makeTempDir('olympus-models-providers-');
  embedHelperScript = await writeFakeEmbedHelperScript(tempDir.dir);
  supervisor = new LocalRunnerSupervisor({
    embedHelperCommand: [process.execPath, embedHelperScript],
    getFreeRamBytes: () => 32 * 1024 * 1024 * 1024,
    runners: {
      'llama-server': async () => ({
        kind: 'llama-server',
        baseUrl: fakeServer.baseUrl,
        apiKey: 'local-test-key',
        isAlive: () => true,
        stop: async () => undefined,
      }),
    },
  });
});

afterAll(async () => {
  await supervisor.stopAll();
  await fakeServer.close();
  await tempDir.cleanup();
  for (const p of createdConformanceFixtures) await unlink(p).catch(() => undefined);
});

// --- L0 ModelProvider conformance suite against all 4 adapters ---

runModelProviderConformance(
  () => ({
    provider: createServerProvider({ baseUrl: fakeServer.baseUrl, apiKey: 'srv-key' }),
    specForJob: (job) => specFor('server', job),
  }),
  'ServerProvider',
);

runModelProviderConformance(
  () => ({
    provider: createTinfoilProvider({
      apiKey: 'tf-test-key',
      clientFactory: () => ({
        ready: async () => undefined,
        fetch: (input, init) => fetch(`${fakeServer.baseUrl.replace(/\/v1$/, '')}${String(input)}`, init),
      }),
    }),
    specForJob: (job) => specFor('tinfoil', job),
  }),
  'TinfoilProvider',
);

runModelProviderConformance(
  () => ({
    provider: createVeniceProvider({ apiKey: 'vn-test-key', baseUrl: fakeServer.baseUrl }),
    specForJob: (job) => specFor('venice', job),
  }),
  'VeniceProvider',
);

runModelProviderConformance(
  () => ({
    provider: createLocalProvider({ supervisor }),
    specForJob: (job) => specFor('local', job),
  }),
  'LocalProvider',
);

// --- Provider-specific security, strict sort, audio chunking, and error-wrapping guarantees ---

describe('Provider-specific guarantees', () => {
  test('tinfoil checks sealed hardware before sending, refuses with key redacted, and classifies connect timeout as unavailable', async () => {
    let fetchCalled = false;
    const secretKey = 'tf-secret-never-leak-999';
    const provider = createTinfoilProvider({
      apiKey: secretKey,
      clientFactory: () => ({
        ready: async () => { throw new AttestationError(`Enclave measurement mismatch while using ${secretKey}`); },
        fetch: async () => { fetchCalled = true; return new Response('{}'); },
      }),
    });
    let caught: unknown;
    try { await provider.run('answer', specFor('tinfoil', 'answer'), { question: 'Test?', system_prompt: 'Answer.', evidence: [] }); } catch (err) { caught = err; }
    expect(fetchCalled).toBe(false);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('provider_error');
      expect(caught.retryable).toBe(false);
      expect(caught.message).toContain('attestation');
      expect(caught.message).not.toContain(secretKey);
    }

    // Connect/ready stall classifies as unavailable (eligible for failover).
    const slowProvider = createTinfoilProvider({
      apiKey: 'tf-key',
      limits: { ...DEFAULT_LIMITS, MODEL_CONNECT_TIMEOUT_MS: 30 },
      clientFactory: () => ({ ready: () => new Promise(() => undefined), fetch: async () => new Response('{}') }),
    });
    let timeoutErr: unknown;
    try { await slowProvider.run('answer', specFor('tinfoil', 'answer'), { question: 'Q?', system_prompt: 'S', evidence: [] }); } catch (err) { timeoutErr = err; }
    expect(isModelCallError(timeoutErr)).toBe(true);
    if (isModelCallError(timeoutErr)) expect(timeoutErr.kind).toBe('unavailable');
  });

  test('tinfoil /v1/decisions computes non-zero billed spend and rejects malformed/missing probabilities as bad_output', async () => {
    const provider = createTinfoilProvider({
      apiKey: 'tf-key',
      clientFactory: () => ({
        ready: async () => undefined,
        fetch: (input, init) => fetch(`${fakeServer.baseUrl.replace(/\/v1$/, '')}${String(input)}`, init),
      }),
    });
    const decisionSpec: ModelSpec = {
      ...specFor('tinfoil', 'sort'),
      quirks: { tinfoil_endpoint: 'decisions', pricing_microusd_per_1m_in: 60_000, pricing_microusd_per_1m_out: 0 },
    };
    const res = await provider.run('sort', decisionSpec, {
      policy_prompt: 'Keep private things Secure.',
      items: [{ item_id: 'd1', window_index: 0, text: 'Public newsletter.' }],
    });
    expect(res.output.verdicts).toHaveLength(1);
    expect(res.output.verdicts[0]?.level).toBe(LEVEL_PRIVATE);
    expect(res.spend.cost_microusd).toBeGreaterThan(0);

    // Malformed probabilities must throw bad_output instead of silently defaulting to Secure.
    const badProbProvider = createTinfoilProvider({
      apiKey: 'tf-key',
      clientFactory: () => ({
        ready: async () => undefined,
        fetch: async () => new Response(JSON.stringify({ answers: [{ probabilities: [] }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
      }),
    });
    let caught: unknown;
    try {
      await badProbProvider.run('sort', decisionSpec, { policy_prompt: 'P', items: [{ item_id: 'd1', window_index: 0, text: 't' }] });
    } catch (err) { caught = err; }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) expect(caught.kind).toBe('bad_output');
  });

  test('strict sort output: rejects missing id, unknown item/window, duplicates, count mismatch, and invalid level as bad_output', async () => {
    const badPayloads = [
      // Missing item_id (must NOT fall back to input.items[idx]).
      JSON.stringify({ verdicts: [{ window_index: 0, level: 0, reason: 'ok' }, { item_id: 'i2', window_index: 1, level: 10, reason: 'ok' }] }),
      // Wrong window_index.
      JSON.stringify({ verdicts: [{ item_id: 'i1', window_index: 9, level: 0, reason: 'ok' }, { item_id: 'i2', window_index: 1, level: 10, reason: 'ok' }] }),
      // Duplicate (i1, 0) omitting (i2, 1).
      JSON.stringify({ verdicts: [{ item_id: 'i1', window_index: 0, level: 0, reason: 'ok' }, { item_id: 'i1', window_index: 0, level: 10, reason: 'ok' }] }),
      // Invalid level (must NOT silently default to LEVEL_SECURE).
      JSON.stringify({ verdicts: [{ item_id: 'i1', window_index: 0, level: 99, reason: 'ok' }, { item_id: 'i2', window_index: 1, level: 10, reason: 'ok' }] }),
      // Unknown string level.
      JSON.stringify({ verdicts: [{ item_id: 'i1', window_index: 0, level: 'maybe', reason: 'ok' }, { item_id: 'i2', window_index: 1, level: 10, reason: 'ok' }] }),
      // Fewer verdicts than requested.
      JSON.stringify({ verdicts: [{ item_id: 'i1', window_index: 0, level: 0, reason: 'ok' }] }),
    ];

    for (const badContent of badPayloads) {
      const srv = await startFakeModelServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: badContent } }] }));
      });
      try {
        const provider = createServerProvider({ baseUrl: srv.baseUrl, apiKey: 'k' });
        let caught: unknown;
        try {
          await provider.run('sort', specFor('server', 'sort'), {
            policy_prompt: 'Sort.',
            items: [
              { item_id: 'i1', window_index: 0, text: 'hello' },
              { item_id: 'i2', window_index: 1, text: 'world' },
            ],
          });
        } catch (err) { caught = err; }
        expect(isModelCallError(caught)).toBe(true);
        if (isModelCallError(caught)) expect(caught.kind).toBe('bad_output');
      } finally {
        await srv.close();
      }
    }
  });

  test('every adapter path wraps JSON and file errors into ModelCallError', async () => {
    const badJsonServer = await startFakeModelServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{not-valid-json');
    });
    try {
      const provider = createServerProvider({ baseUrl: badJsonServer.baseUrl, apiKey: 'k' });
      let jsonErr: unknown;
      try { await provider.run('answer', specFor('server', 'answer'), { question: 'Q?', system_prompt: 'S', evidence: [] }); } catch (err) { jsonErr = err; }
      expect(isModelCallError(jsonErr)).toBe(true);
      if (isModelCallError(jsonErr)) expect(jsonErr.kind).toBe('bad_output');

      let fileErr: unknown;
      try { await provider.run('transcribe', specFor('server', 'transcribe'), { audio_path: '/tmp/definitely-missing-olympus-file.wav' }); } catch (err) { fileErr = err; }
      expect(isModelCallError(fileErr)).toBe(true);
      if (isModelCallError(fileErr)) expect(fileErr.kind).toBe('provider_error');

      let imgFileErr: unknown;
      try { await provider.run('see', specFor('server', 'see'), { image_path: '/tmp/definitely-missing-olympus-img.jpg', mime_type: 'image/jpeg', prompt: 'read' }); } catch (err) { imgFileErr = err; }
      expect(isModelCallError(imgFileErr)).toBe(true);
      if (isModelCallError(imgFileErr)) expect(imgFileErr.kind).toBe('provider_error');
    } finally {
      await badJsonServer.close();
    }
  });

  test('transcribe cuts WAV audio to AUDIO_CHUNK_MAX_SECONDS (or lower model quirk), calls onProgress per chunk, and offsets segments', async () => {
    let chunkIndex = 0;
    const chunkServer = await startFakeModelServer((req, res) => {
      if (req.url === '/v1/audio/transcriptions') {
        chunkIndex += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          text: `part${chunkIndex}`,
          language: 'en',
          duration: chunkIndex < 3 ? 2 : 1,
          segments: [{ start: 0, end: 1, text: `seg${chunkIndex}` }],
        }));
        return;
      }
      res.writeHead(404); res.end();
    });
    try {
      const wavPath = join(tempDir.dir, 'five-sec.wav');
      await writeFile(wavPath, makeSyntheticPcmWav(5));
      const limits: Limits = { ...DEFAULT_LIMITS, AUDIO_CHUNK_MAX_SECONDS: 4 };
      // Model quirk max_audio_seconds (2) is lower than AUDIO_CHUNK_MAX_SECONDS (4), so 5s -> 3 chunks (2s + 2s + 1s).
      const provider = createServerProvider({ baseUrl: chunkServer.baseUrl, apiKey: 'k', limits });
      let ticks = 0;
      const out = await provider.run(
        'transcribe',
        { ...specFor('server', 'transcribe'), quirks: { max_audio_seconds: 2 } },
        { audio_path: wavPath },
        { onProgress: () => { ticks += 1; } },
      );
      expect(chunkIndex).toBe(3);
      expect(ticks).toBe(3);
      expect(out.output.text).toBe('part1 part2 part3');
      expect(out.output.duration_seconds).toBe(5);
      expect(out.output.segments?.map((s) => s.start_sec)).toEqual([0, 2, 4]);
    } finally {
      await chunkServer.close();
    }
  });

  test('venice refuses tee, e2ee, and anonymized modes and sends privacy venice_parameters in private mode', async () => {
    const provider = createVeniceProvider({ apiKey: 'vn-key', baseUrl: fakeServer.baseUrl });
    for (const mode of ['tee', 'e2ee', 'anonymized']) {
      let caught: unknown;
      try {
        await provider.run('answer', { ...specFor('venice', 'answer'), quirks: { venice_mode: mode } }, { question: 'Q?', system_prompt: 'S', evidence: [] });
      } catch (err) { caught = err; }
      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) {
        expect(caught.kind).toBe('provider_error');
        expect(caught.message).toContain(mode);
      }
    }

    const beforeCount = fakeServer.requests.length;
    await provider.run('answer', specFor('venice', 'answer'), { question: 'Q?', system_prompt: 'S', evidence: [] });
    const parsedBody = JSON.parse(fakeServer.requests[beforeCount]!.body) as { venice_parameters?: Record<string, unknown> };
    expect(parsedBody.venice_parameters?.enable_web_search).toBe('off');
    expect(parsedBody.venice_parameters?.include_venice_system_prompt).toBe(false);
    expect(parsedBody.venice_parameters?.disable_thinking).toBe(true);
  });

  test('enforces provider byte/length cap quirks and splits embed/rerank into bounded batches', async () => {
    const serverProvider = createServerProvider({ baseUrl: fakeServer.baseUrl, apiKey: 'srv-key' });
    const reqCountBefore = fakeServer.requests.length;

    let imgErr: unknown;
    try {
      await serverProvider.run('see', { ...specFor('server', 'see'), quirks: { max_image_bytes: 4 } }, { image_bytes: new Uint8Array(16), mime_type: 'image/jpeg', prompt: 'read' });
    } catch (err) { imgErr = err; }
    expect(isModelCallError(imgErr) && imgErr.message.includes('max_image_bytes')).toBe(true);

    let charErr: unknown;
    try {
      await serverProvider.run('rerank', { ...specFor('server', 'rerank'), quirks: { max_input_chars: 5 } }, { query: 'q', documents: [{ id: 'd1', text: 'too long text' }] });
    } catch (err) { charErr = err; }
    expect(isModelCallError(charErr) && charErr.message.includes('max_input_chars')).toBe(true);
    expect(fakeServer.requests.length).toBe(reqCountBefore);

    // Local embed-stdio splits 5 items into 3 batches (2+2+1) and reports progress per batch.
    const localProvider = createLocalProvider({ supervisor });
    let embedTicks = 0;
    const embedRes = await localProvider.run(
      'embed',
      { ...specFor('local', 'embed'), quirks: { runner: 'embed-stdio', max_batch_items: 2 } },
      { items: [{ id: 'e1', text: 'a' }, { id: 'e2', text: 'b' }, { id: 'e3', text: 'c' }, { id: 'e4', text: 'd' }, { id: 'e5', text: 'e' }] },
      { onProgress: () => { embedTicks += 1; } },
    );
    expect(embedRes.output.vectors.map((v) => v.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(embedTicks).toBe(3);

    // Rerank splits 5 docs into 3 batches, merges descending, respects top_n.
    const reqsBefore = fakeServer.requests.length;
    let rerankTicks = 0;
    const rerankRes = await serverProvider.run(
      'rerank',
      { ...specFor('server', 'rerank'), quirks: { max_batch_items: 2 } },
      {
        query: 'invoice', top_n: 2,
        documents: [
          { id: 'd1', text: 'pasta recipe' }, { id: 'd2', text: 'garden notes' }, { id: 'd3', text: 'meeting agenda' },
          { id: 'd4', text: 'Invoice #999 target' }, { id: 'd5', text: 'weather report' },
        ],
      },
      { onProgress: () => { rerankTicks += 1; } },
    );
    expect(fakeServer.requests.length - reqsBefore).toBe(3);
    expect(rerankTicks).toBe(3);
    expect(rerankRes.output.results).toHaveLength(2);
    expect(rerankRes.output.results[0]?.id).toBe('d4');
  });
});
