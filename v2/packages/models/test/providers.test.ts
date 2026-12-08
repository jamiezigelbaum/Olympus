// Provider conformance suite (L0) + adapter-specific security/behaviour checks for all 4 providers.

import { AttestationError } from 'tinfoil';
import { runModelProviderConformance } from '@olympus/memory-core/conformance/model-provider';
import { LEVEL_PRIVATE, type ModelJob, type ModelSpec } from '@olympus/memory-core';
import { afterAll, beforeAll, describe, expect, makeTempDir, test, type TempDirHandle } from '../../../testkit.ts';
import {
  createLocalProvider,
  createServerProvider,
  createTinfoilProvider,
  createVeniceProvider,
  isModelCallError,
  LocalRunnerSupervisor,
  TRUST_LABELS,
} from '../src/index.ts';
import { startFakeModelServer, writeFakeEmbedHelperScript, type FakeModelServer } from './helpers.ts';

let fakeServer: FakeModelServer;
let tempDir: TempDirHandle;
let embedHelperScript: string;
let supervisor: LocalRunnerSupervisor;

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
        stop: async () => undefined,
      }),
    },
  });
});

afterAll(async () => {
  await supervisor.stopAll();
  await fakeServer.close();
  await tempDir.cleanup();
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
});
