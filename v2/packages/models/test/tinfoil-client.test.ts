// Tinfoil SDK v2.1.0 adapter tests: lazy RouterHTTPClient lifecycle, relative URL resolution,
// retry after failed init, and trust-failure vs network-error failover boundaries.

import { DEFAULT_LIMITS, isModelCallError, type ModelSpendLedger } from '@olympus/memory-core';
import { AttestationError, ConfigurationError, NetworkError, type RouterOptions } from 'tinfoil';
import { describe, expect, test } from '../../../testkit.ts';
import {
  createModelRouter,
  createRouterAttestedClient,
  createTinfoilProvider,
  createVeniceProvider,
  parseModelsYaml,
  TRUST_LABELS,
  type RouterClientLike,
} from '../src/index.ts';
import { startFakeModelServer } from './helpers.ts';

const FAILOVER_YAML = `
models:
  tinfoil-primary:
    provider: tinfoil
    provider_model_id: deepseek-v4-1-flash
    trust_kind: sealed_hardware
    trust_label: "${TRUST_LABELS.sealed_hardware}"
    context_window: 131072
    capabilities: { structured_output: true }
    quirks: { pricing_microusd_per_1m_in: 600000, pricing_microusd_per_1m_out: 1450000 }
  venice-backup:
    provider: venice
    provider_model_id: fake-model
    trust_kind: provider_promise
    trust_label: "${TRUST_LABELS.provider_promise}"
    context_window: 131072
    capabilities: { structured_output: true }
    quirks: { pricing_microusd_per_1m_in: 130000, pricing_microusd_per_1m_out: 260000 }
jobs:
  answer: [tinfoil-primary, venice-backup]
  sort: []
  embed: []
  rerank: []
  transcribe: []
  see: []
`;

function makeSpending(): ModelSpendLedger {
  return {
    async checkDailyCap(bucket) {
      return {
        allowed: true,
        bucket,
        spent_microusd: 0,
        cap_microusd: DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
      };
    },
    async recordSpend() {},
  };
}

describe('Tinfoil SDK v2 RouterHTTPClient adapter', () => {
  test('lazily creates client, coalesces concurrent ready() calls, and resolves relative paths against baseURL', async () => {
    let createCalls = 0;
    let verifyCalls = 0;
    const seenUrls: string[] = [];

    const fakeRouter: RouterClientLike = {
      baseURL: 'https://router-1.tinfoil.sh/',
      async ensureVerified() {
        verifyCalls += 1;
      },
      fetch: async (input) => {
        seenUrls.push(String(input));
        return new Response('{}', { status: 200 });
      },
    };

    const handle = createRouterAttestedClient({}, async () => {
      createCalls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return fakeRouter;
    });

    expect(createCalls).toBe(0);
    await Promise.all([handle.ready(), handle.ready()]);
    expect(createCalls).toBe(1);
    expect(verifyCalls).toBe(2);

    await handle.fetch('/v1/chat/completions', { method: 'POST' });
    await handle.fetch('v1/decisions', { method: 'POST' });
    await handle.fetch('https://router-1.tinfoil.sh/v1/audio/transcriptions', { method: 'POST' });

    expect(seenUrls).toEqual([
      'https://router-1.tinfoil.sh/v1/chat/completions',
      'https://router-1.tinfoil.sh/v1/decisions',
      'https://router-1.tinfoil.sh/v1/audio/transcriptions',
    ]);
  });

  test('preserves proxy mount path in baseURL when resolving leading-slash API paths', async () => {
    const seenUrls: string[] = [];
    const handle = createRouterAttestedClient(
      { transport: { kind: 'ehbp', proxyURL: 'https://proxy.example.com/tinfoil/relay/' } },
      async () => ({
        baseURL: 'https://proxy.example.com/tinfoil/relay/',
        async ensureVerified() {},
        fetch: async (input) => {
          seenUrls.push(String(input));
          return new Response('{}', { status: 200 });
        },
      }),
    );

    await handle.ready();
    await handle.fetch('/v1/chat/completions', { method: 'POST' });
    expect(seenUrls).toEqual(['https://proxy.example.com/tinfoil/relay/v1/chat/completions']);
  });

  test('retries router creation after an initial failure instead of caching the rejection', async () => {
    let attempts = 0;
    const handle = createRouterAttestedClient({}, async () => {
      attempts += 1;
      if (attempts === 1) throw new NetworkError('temporary discovery failure');
      return {
        baseURL: 'https://inference.tinfoil.sh/',
        async ensureVerified() {},
        fetch: async () => new Response('{}', { status: 200 }),
      };
    });

    let firstErr: unknown;
    try {
      await handle.ready();
    } catch (err) {
      firstErr = err;
    }
    expect(firstErr instanceof NetworkError).toBe(true);
    expect(attempts).toBe(1);

    await handle.ready();
    expect(attempts).toBe(2);
  });

  test('forwards transport and userCacheSecret options to clientFactory and defaults transport to platform default', () => {
    const seenConfigs: RouterOptions[] = [];

    const defaultProvider = createTinfoilProvider({
      apiKey: 'tf-key',
      limits: DEFAULT_LIMITS,
      spending: makeSpending(),
      clientFactory: (cfg) => {
        seenConfigs.push(cfg);
        return { ready: async () => undefined, fetch: async () => new Response('{}') };
      },
    });

    const explicitProvider = createTinfoilProvider({
      apiKey: 'tf-key',
      userCacheSecret: 'opaque-secret',
      transport: { kind: 'ehbp' },
      limits: DEFAULT_LIMITS,
      spending: makeSpending(),
      clientFactory: (cfg) => {
        seenConfigs.push(cfg);
        return { ready: async () => undefined, fetch: async () => new Response('{}') };
      },
    });

    const registry = parseModelsYaml(FAILOVER_YAML);
    const spec = registry.models['tinfoil-primary']!;
    void defaultProvider.isAvailable(spec);
    void explicitProvider.isAvailable(spec);

    expect(seenConfigs).toEqual([
      {},
      { transport: { kind: 'ehbp' }, userCacheSecret: 'opaque-secret' },
    ]);
  });

  test('fails closed on AttestationError and ConfigurationError, and fails over on NetworkError', async () => {
    const backup = await startFakeModelServer();
    try {
      const registry = parseModelsYaml(FAILOVER_YAML);

      for (const trustErr of [
        new AttestationError('invalid V3 attestation document'),
        new ConfigurationError('invalid transport configuration'),
      ]) {
        const postsBefore = backup.requests.filter((r) => r.method === 'POST').length;
        const router = createModelRouter({
          registry,
          limits: DEFAULT_LIMITS,
          spending: makeSpending(),
          providers: [
            createTinfoilProvider({
              apiKey: 'tf-key',
              limits: DEFAULT_LIMITS,
              clientFactory: () => ({
                ready: async () => {
                  throw trustErr;
                },
                fetch: async () => new Response('{}'),
              }),
            }),
            createVeniceProvider({
              apiKey: 'vn-key',
              baseUrl: backup.baseUrl,
              limits: DEFAULT_LIMITS,
            }),
          ],
        });

        let caught: unknown;
        try {
          await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
        } catch (err) {
          caught = err;
        }
        expect(backup.requests.filter((r) => r.method === 'POST').length).toBe(postsBefore);
        expect(isModelCallError(caught)).toBe(true);
        if (isModelCallError(caught)) {
          expect(caught.kind).toBe('provider_error');
          expect(caught.retryable).toBe(false);
        }
      }

      const netRouter = createModelRouter({
        registry,
        limits: DEFAULT_LIMITS,
        spending: makeSpending(),
        providers: [
          createTinfoilProvider({
            apiKey: 'tf-key',
            limits: DEFAULT_LIMITS,
            clientFactory: () => ({
              ready: async () => {
                throw new NetworkError('router unreachable');
              },
              fetch: async () => new Response('{}'),
            }),
          }),
          createVeniceProvider({
            apiKey: 'vn-key',
            baseUrl: backup.baseUrl,
            limits: DEFAULT_LIMITS,
          }),
        ],
      });

      const res = await netRouter.run('answer', {
        question: 'Q?',
        system_prompt: 'S',
        evidence: [],
      });
      expect(res.model_short_name).toBe('venice-backup');
    } finally {
      await backup.close();
    }
  });
});
