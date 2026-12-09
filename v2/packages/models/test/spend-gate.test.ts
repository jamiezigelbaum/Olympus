// Additional edge-case tests for the sharpened transport and spend-gate guarantees (rules 1, 2, 3, 5).

import type { Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_LIMITS,
  ModelCallError,
  isModelCallError,
  type Limits,
  type ModelSpendLedger,
} from '@olympus/memory-core';
import { afterEach, describe, expect, test } from '../../../testkit.ts';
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

const servers: FakeModelServer[] = [];
const sockets = new Set<Socket>();

async function listen(handler: FakeRouteHandler = defaultOpenAIHandler): Promise<FakeModelServer> {
  const server = await startFakeModelServer((req, res, raw) => {
    sockets.add(raw.socket);
    return handler(req, res, raw);
  });
  servers.push(server);
  return server;
}

afterEach(async () => {
  for (const s of sockets) {
    s.destroy();
  }
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const TOKEN_PRICED_YAML = `
models:
  venice-priced:
    provider: venice
    provider_model_id: fake-model
    trust_kind: provider_promise
    context_window: 4096
    quirks:
      pricing_microusd_per_1m_in: 1000000
      pricing_microusd_per_1m_out: 1000000
  tinfoil-chat:
    provider: tinfoil
    provider_model_id: fake-model
    trust_kind: sealed_hardware
    context_window: 4096
    quirks:
      pricing_microusd_per_call: 1
  server-backup:
    provider: server
    provider_model_id: fake-model
    trust_kind: provider_promise
    context_window: 4096
jobs:
  answer: [venice-priced, server-backup]
`;

const SAMPLE_ANSWER = {
  question: 'Short question',
  system_prompt: 'Use evidence.',
  evidence: [],
};

describe('SpendGate and sharpened transport edge cases', () => {
  test('admission estimate counts max_output_tokens and stops at cap before sending', async () => {
    const server = await listen();
    const capLimits: Limits = {
      ...DEFAULT_LIMITS,
      PROVIDER_DAILY_CAP_MICROUSD: 50,
    };
    const ledger: ModelSpendLedger = {
      async checkDailyCap(bucket) {
        return { allowed: true, bucket, spent_microusd: 0, cap_microusd: 50 };
      },
      async recordSpend() {},
    };
    const router = createModelRouter({
      registry: parseModelsYaml(TOKEN_PRICED_YAML),
      providers: [
        createVeniceProvider({ baseUrl: server.baseUrl, apiKey: 'k', limits: capLimits }),
      ],
      limits: capLimits,
      spending: ledger,
      spendBucket: 'est-bucket',
    });

    let caught: unknown;
    try {
      await router.run('answer', { ...SAMPLE_ANSWER, max_output_tokens: 100 });
    } catch (err) {
      caught = err;
    }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('cap_reached');
      expect(caught.retryable).toBe(false);
    }
    expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  test('ledger read failure at admission refuses with retryable provider_error and sends nothing', async () => {
    const server = await listen();
    const failingReadLedger: ModelSpendLedger = {
      async checkDailyCap() {
        throw new Error('sqlite read busy');
      },
      async recordSpend() {},
    };
    const router = createModelRouter({
      registry: parseModelsYaml(TOKEN_PRICED_YAML),
      providers: [
        createVeniceProvider({ baseUrl: server.baseUrl, apiKey: 'k', limits: DEFAULT_LIMITS }),
        createServerProvider({ baseUrl: server.baseUrl, apiKey: 'k', limits: DEFAULT_LIMITS }),
      ],
      limits: DEFAULT_LIMITS,
      spending: failingReadLedger,
    });

    let caught: unknown;
    try {
      await router.run('answer', SAMPLE_ANSWER);
    } catch (err) {
      caught = err;
    }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('provider_error');
      expect(caught.retryable).toBe(true);
      expect(caught.message).toMatch(/spend.*record|record.*spend/i);
    }
    expect(server.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  test('failed spend write on an HTTP 502 error preserves the typed error with spend and retries pending row', async () => {
    let failFirstPost = true;
    const server = await listen((req, res) => {
      if (req.method === 'POST' && failFirstPost) {
        failFirstPost = false;
        res.writeHead(502, { 'content-type': 'text/plain' });
        res.end('bad gateway');
        return;
      }
      defaultOpenAIHandler(req, res);
    });

    const rows: Parameters<ModelSpendLedger['recordSpend']>[0][] = [];
    let failFirstWrite = true;
    const ledger: ModelSpendLedger = {
      async checkDailyCap(bucket) {
        const spent = rows.reduce((s, r) => s + r.cost_microusd, 0);
        return {
          allowed: spent < DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
          bucket,
          spent_microusd: spent,
          cap_microusd: DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
        };
      },
      async recordSpend(row) {
        if (failFirstWrite) {
          failFirstWrite = false;
          throw new Error('disk full');
        }
        rows.push(row);
      },
    };
    const router = createModelRouter({
      registry: parseModelsYaml(TOKEN_PRICED_YAML),
      providers: [
        createVeniceProvider({ baseUrl: server.baseUrl, apiKey: 'k', limits: DEFAULT_LIMITS }),
      ],
      limits: DEFAULT_LIMITS,
      spending: ledger,
    });

    let caught: unknown;
    try {
      await router.run('answer', SAMPLE_ANSWER);
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof ModelCallError).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('provider_error');
      expect(caught.retryable).toBe(true);
      expect(caught.message).toContain('HTTP 502');
      expect(caught.spend?.cost_microusd).toBe(0);
    }
    expect(rows).toHaveLength(0);

    const ok = await router.run('answer', SAMPLE_ANSWER);
    expect(ok.model_short_name).toBe('venice-priced');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.cost_microusd).toBe(0);
    expect(rows[1]?.cost_microusd).toBeGreaterThan(0);
  });

  test('preflight timer firing after headers arrived ends as retryable provider_error without failover', async () => {
    const fastLimits: Limits = { ...DEFAULT_LIMITS, MODEL_CONNECT_TIMEOUT_MS: 80 };
    const primary = await listen((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"data":[');
        // Leave body open past MODEL_CONNECT_TIMEOUT_MS.
        return;
      }
      defaultOpenAIHandler(req, res);
    });
    const backup = await listen();
    const router = createModelRouter({
      registry: parseModelsYaml(TOKEN_PRICED_YAML),
      providers: [
        createVeniceProvider({ baseUrl: primary.baseUrl, apiKey: 'k', limits: fastLimits }),
        createServerProvider({ baseUrl: backup.baseUrl, apiKey: 'k', limits: fastLimits }),
      ],
      limits: fastLimits,
      spending: {
        async checkDailyCap(bucket) {
          return { allowed: true, bucket, spent_microusd: 0, cap_microusd: 1_000_000 };
        },
        async recordSpend() {},
      },
    });

    let caught: unknown;
    try {
      await router.run('answer', SAMPLE_ANSWER);
    } catch (err) {
      caught = err;
    }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('provider_error');
      expect(caught.retryable).toBe(true);
    }
    expect(backup.requests).toHaveLength(0);
  });

  test('connection-bound Tinfoil and server proofs do not expire past MODEL_TRUST_RECHECK_MS', async () => {
    const server = await listen();
    let readyCalls = 0;
    const start = Date.parse('2026-01-01T00:00:00Z');
    let now = start;

    const router = createModelRouter({
      registry: parseModelsYaml(`
models:
  tinfoil-chat:
    provider: tinfoil
    provider_model_id: fake-model
    trust_kind: sealed_hardware
    context_window: 4096
    quirks: { pricing_microusd_per_call: 1 }
  server-chat:
    provider: server
    provider_model_id: fake-model
    trust_kind: provider_promise
    context_window: 4096
    capabilities: { vision: true }
jobs:
  answer: [tinfoil-chat]
  see: [server-chat]
`),
      providers: [
        createTinfoilProvider({
          apiKey: 'k',
          limits: DEFAULT_LIMITS,
          clientFactory: () => ({
            async ready() {
              readyCalls += 1;
            },
            fetch: (url, init) => {
              const loopback = new URL(server.baseUrl);
              const req = new URL(String(url), loopback);
              loopback.pathname = req.pathname;
              loopback.search = req.search;
              return fetch(loopback, init);
            },
          }),
        }),
        createServerProvider({ baseUrl: server.baseUrl, apiKey: 'k', limits: DEFAULT_LIMITS }),
      ],
      limits: DEFAULT_LIMITS,
      spending: {
        async checkDailyCap(bucket) {
          return { allowed: true, bucket, spent_microusd: 0, cap_microusd: 1_000_000 };
        },
        async recordSpend() {},
      },
      now: () => now,
    });

    await router.run('answer', SAMPLE_ANSWER);
    await router.run('see', {
      image_bytes: Uint8Array.of(1, 2),
      mime_type: 'image/png',
      prompt: 'read',
    });

    now = start + DEFAULT_LIMITS.MODEL_TRUST_RECHECK_MS * 10;
    await router.run('answer', SAMPLE_ANSWER);
    await router.run('see', {
      image_bytes: Uint8Array.of(1, 2),
      mime_type: 'image/png',
      prompt: 'read',
    });

    expect(readyCalls).toBe(1);
    expect(server.requests.filter((r) => r.method === 'GET')).toHaveLength(1);
  });

  test('headers immediately followed by silence before first body byte waits for first-byte stall window', async () => {
    const fastLimits: Limits = {
      ...DEFAULT_LIMITS,
      MODEL_FIRST_BYTE_STALL_MS: 220,
      MODEL_STREAM_STALL_MS: 60,
    };
    const server = await listen(async (req, res) => {
      if (req.method !== 'POST') {
        defaultOpenAIHandler(req, res);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.flushHeaders();
      await delay(fastLimits.MODEL_STREAM_STALL_MS * 2);
      res.end('data: {"choices":[{"delta":{"content":"delayed-first-byte"}}]}\n\ndata: [DONE]\n\n');
    });
    const router = createModelRouter({
      registry: parseModelsYaml(`
models:
  own:
    provider: server
    provider_model_id: fake-model
    trust_kind: provider_promise
    context_window: 4096
jobs:
  answer: [own]
`),
      providers: [createServerProvider({ baseUrl: server.baseUrl, limits: fastLimits })],
      limits: fastLimits,
    });

    const result = await router.run('answer', SAMPLE_ANSWER);
    expect(result.output.text).toBe('delayed-first-byte');
  });
});
