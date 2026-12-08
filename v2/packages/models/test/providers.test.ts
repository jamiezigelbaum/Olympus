// Provider conformance suite (L0) + adapter-specific security/behaviour checks for all 4 providers.

import { existsSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AttestationError } from 'tinfoil';
import { runModelProviderConformance } from '@olympus/memory-core/conformance/model-provider';
import { isModelCallError, LEVEL_PRIVATE, type ModelJob, type ModelSpec } from '@olympus/memory-core';
import { afterAll, beforeAll, describe, expect, makeTempDir, test, type TempDirHandle } from '../../../testkit.ts';
import {
  createLocalProvider,
  createServerProvider,
  createTinfoilProvider,
  createVeniceProvider,
  LocalRunnerSupervisor,
  TRUST_LABELS,
} from '../src/index.ts';
import { startFakeModelServer, writeFakeEmbedHelperScript, type FakeModelServer } from './helpers.ts';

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
    provider === 'tinfoil' ? 'sealed_hardware' : provider === 'venice' ? 'provider_promise' : 'local';
  return {
    short_name: `${provider}-test-${job}`,
    provider,
    provider_model_id: 'fake-model',
    trust_kind: trustKind,
    trust_label: TRUST_LABELS[trustKind],
    context_window: 32768,
    capabilities: { vision: true, structured_output: true },
    quirks: provider === 'venice' ? { venice_mode: 'private', disable_thinking: true } : {},
  };
}

beforeAll(async () => {
  // L0's conformance suite passes /tmp/synthetic.wav and /tmp/synthetic.jpg to transcribe/see.
  for (const [p, bytes] of [
    ['/tmp/synthetic.wav', Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'binary')],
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
  for (const p of createdConformanceFixtures) {
    await unlink(p).catch(() => undefined);
  }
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

// --- Provider-specific security & protocol checks ---

describe('Provider-specific guarantees', () => {
  test('tinfoil checks sealed hardware before sending and refuses with key redacted on failure', async () => {
    let fetchCalled = false;
    const secretKey = 'tf-secret-never-leak-999';
    const provider = createTinfoilProvider({
      apiKey: secretKey,
      clientFactory: () => ({
        ready: async () => {
          throw new AttestationError(`Enclave measurement mismatch while using ${secretKey}`);
        },
        fetch: async () => {
          fetchCalled = true;
          return new Response('{}');
        },
      }),
    });

    let caught: unknown;
    try {
      await provider.run('answer', specFor('tinfoil', 'answer'), {
        question: 'Test?',
        system_prompt: 'Answer.',
        evidence: [],
      });
    } catch (err) {
      caught = err;
    }
    expect(fetchCalled).toBe(false);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('provider_error');
      expect(caught.retryable).toBe(false);
      expect(caught.message).toContain('attestation');
      expect(caught.message).not.toContain(secretKey);
    }
  });

  test('tinfoil supports /v1/decisions for sort models with tinfoil_endpoint: decisions', async () => {
    const provider = createTinfoilProvider({
      apiKey: 'tf-key',
      clientFactory: () => ({
        ready: async () => undefined,
        fetch: (input, init) => fetch(`${fakeServer.baseUrl.replace(/\/v1$/, '')}${String(input)}`, init),
      }),
    });
    const decisionSpec: ModelSpec = {
      ...specFor('tinfoil', 'sort'),
      quirks: { tinfoil_endpoint: 'decisions' },
    };
    const res = await provider.run('sort', decisionSpec, {
      policy_prompt: 'Keep private things Secure.',
      items: [{ item_id: 'd1', window_index: 0, text: 'Public newsletter.' }],
    });
    expect(res.output.verdicts).toHaveLength(1);
    expect(res.output.verdicts[0]?.level).toBe(LEVEL_PRIVATE);
  });

  test('venice refuses anonymized mode and sends privacy venice_parameters in private mode', async () => {
    const provider = createVeniceProvider({ apiKey: 'vn-key', baseUrl: fakeServer.baseUrl });
    const anonSpec: ModelSpec = {
      ...specFor('venice', 'answer'),
      quirks: { venice_mode: 'anonymized' },
    };
    let caught: unknown;
    try {
      await provider.run('answer', anonSpec, { question: 'Q?', system_prompt: 'S', evidence: [] });
    } catch (err) {
      caught = err;
    }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('provider_error');
      expect(caught.message).toContain('anonymized');
    }

    const beforeCount = fakeServer.requests.length;
    await provider.run('answer', specFor('venice', 'answer'), { question: 'Q?', system_prompt: 'S', evidence: [] });
    const lastReq = fakeServer.requests[beforeCount];
    const parsedBody = JSON.parse(lastReq!.body) as { venice_parameters?: Record<string, unknown> };
    expect(parsedBody.venice_parameters?.enable_web_search).toBe('off');
    expect(parsedBody.venice_parameters?.include_venice_system_prompt).toBe(false);
    expect(parsedBody.venice_parameters?.disable_thinking).toBe(true);
  });

  test('every provider rejects an already-aborted call with ModelCallError(cancelled)', async () => {
    const providers = [
      createServerProvider({ baseUrl: fakeServer.baseUrl }),
      createTinfoilProvider({ apiKey: 'k' }),
      createVeniceProvider({ apiKey: 'k', baseUrl: fakeServer.baseUrl }),
      createLocalProvider({ supervisor }),
    ];
    for (const p of providers) {
      const ac = new AbortController();
      ac.abort(new Error('preempt'));
      let caught: unknown;
      try {
        await p.run('answer', specFor(p.providerId, 'answer'), { question: 'Q?', system_prompt: 'S', evidence: [] }, { signal: ac.signal });
      } catch (err) {
        caught = err;
      }
      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) {
        expect(caught.kind).toBe('cancelled');
        expect(caught.provider).toBe(p.providerId);
        expect(caught.retryable).toBe(false);
      }
    }
  });

  test('enforces provider byte/length cap quirks before sending (max_audio_bytes, max_image_bytes, max_input_chars)', async () => {
    const serverProvider = createServerProvider({ baseUrl: fakeServer.baseUrl, apiKey: 'srv-key' });
    const audioPath = join(tempDir.dir, 'oversized.wav');
    await writeFile(audioPath, Buffer.alloc(64, 1));
    const reqCountBefore = fakeServer.requests.length;

    let audioErr: unknown;
    try {
      await serverProvider.run(
        'transcribe',
        { ...specFor('server', 'transcribe'), quirks: { max_audio_bytes: 32 } },
        { audio_path: audioPath },
      );
    } catch (err) {
      audioErr = err;
    }
    expect(isModelCallError(audioErr)).toBe(true);
    if (isModelCallError(audioErr)) {
      expect(audioErr.kind).toBe('provider_error');
      expect(audioErr.message).toContain('max_audio_bytes');
    }

    let imgErr: unknown;
    try {
      await serverProvider.run(
        'see',
        { ...specFor('server', 'see'), quirks: { max_image_bytes: 4 } },
        { image_bytes: new Uint8Array(16), mime_type: 'image/jpeg', prompt: 'read' },
      );
    } catch (err) {
      imgErr = err;
    }
    expect(isModelCallError(imgErr)).toBe(true);
    if (isModelCallError(imgErr)) {
      expect(imgErr.kind).toBe('provider_error');
      expect(imgErr.message).toContain('max_image_bytes');
    }

    let charErr: unknown;
    try {
      await serverProvider.run(
        'rerank',
        { ...specFor('server', 'rerank'), quirks: { max_input_chars: 5 } },
        { query: 'q', documents: [{ id: 'd1', text: 'too long text' }] },
      );
    } catch (err) {
      charErr = err;
    }
    expect(isModelCallError(charErr)).toBe(true);
    if (isModelCallError(charErr)) expect(charErr.message).toContain('max_input_chars');
    // None of the refused calls reached the HTTP server.
    expect(fakeServer.requests.length).toBe(reqCountBefore);
  });

  test('splits embed and rerank into bounded batches from quirks.max_batch_items and fires onProgress after each batch', async () => {
    // 1. Local embed-stdio splits 5 items into 3 batches (2 + 2 + 1).
    const localProvider = createLocalProvider({ supervisor });
    let embedTicks = 0;
    const embedRes = await localProvider.run(
      'embed',
      { ...specFor('local', 'embed'), quirks: { runner: 'embed-stdio', max_batch_items: 2 } },
      {
        items: [
          { id: 'e1', text: 'a' }, { id: 'e2', text: 'b' },
          { id: 'e3', text: 'c' }, { id: 'e4', text: 'd' },
          { id: 'e5', text: 'e' },
        ],
      },
      { onProgress: () => { embedTicks += 1; } },
    );
    expect(embedRes.output.vectors.map((v) => v.id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5']);
    expect(embedTicks).toBe(3);

    // 2. Rerank splits 5 documents into 3 batches (2 + 2 + 1), merges scores descending, and respects top_n.
    const serverProvider = createServerProvider({ baseUrl: fakeServer.baseUrl, apiKey: 'srv-key' });
    const reqsBefore = fakeServer.requests.length;
    let rerankTicks = 0;
    const rerankRes = await serverProvider.run(
      'rerank',
      { ...specFor('server', 'rerank'), quirks: { max_batch_items: 2 } },
      {
        query: 'invoice',
        top_n: 2,
        documents: [
          { id: 'd1', text: 'pasta recipe' },
          { id: 'd2', text: 'garden notes' },
          { id: 'd3', text: 'meeting agenda' },
          { id: 'd4', text: 'Invoice #999 target' },
          { id: 'd5', text: 'weather report' },
        ],
      },
      { onProgress: () => { rerankTicks += 1; } },
    );
    expect(fakeServer.requests.length - reqsBefore).toBe(3);
    expect(rerankTicks).toBe(3);
    expect(rerankRes.output.results).toHaveLength(2);
    expect(rerankRes.output.results[0]?.id).toBe('d4');
  });

  test('transcribe consumes SSE streaming progress when provider streams', async () => {
    const sseServer = await startFakeModelServer((req, res) => {
      if (req.url === '/v1/audio/transcriptions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ delta: 'Hello ' })}\n\n`);
        res.write(`data: ${JSON.stringify({ delta: 'world.' })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const serverProvider = createServerProvider({ baseUrl: sseServer.baseUrl, apiKey: 'k' });
      const wavPath = join(tempDir.dir, 'stream.wav');
      await writeFile(wavPath, Buffer.from('RIFF', 'utf8'));
      let ticks = 0;
      const out = await serverProvider.run(
        'transcribe',
        specFor('server', 'transcribe'),
        { audio_path: wavPath },
        { onProgress: () => { ticks += 1; } },
      );
      expect(out.output.text).toBe('Hello world.');
      expect(ticks).toBeGreaterThanOrEqual(1);
    } finally {
      await sseServer.close();
    }
  });
});
