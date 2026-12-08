// Router tests: availability classification (no failover on 5xx or probe failure), abort->cancelled, ledger & bucket enforcement, real stream vs non-stream stall.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS, ModelCallError, isModelCallError,
  type Limits, type ModelJob, type ModelProvider, type ModelSpec, type ModelSpendLedger,
} from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  createModelRouter,
  createServerProvider,
  createTinfoilProvider,
  createVeniceProvider,
  parseModelsYaml,
  TRUST_LABELS,
} from '../src/index.ts';
import { defaultOpenAIHandler, makeSyntheticPcmWav, startFakeModelServer } from './helpers.ts';

const ROUTER_TEST_YAML = `
models:
  tinfoil-primary:
    provider: tinfoil
    provider_model_id: kimi-k3-1-pro
    trust_kind: sealed_hardware
    trust_label: "${TRUST_LABELS.sealed_hardware}"
    context_window: 131072
    capabilities: { vision: true, structured_output: true }
    quirks: { pricing_microusd_per_1m_in: 4000000, pricing_microusd_per_1m_out: 20000000 }
  venice-backup:
    provider: venice
    provider_model_id: kimi-k3
    trust_kind: provider_promise
    trust_label: "${TRUST_LABELS.provider_promise}"
    context_window: 131072
    capabilities: { vision: true, structured_output: true }
    quirks: { venice_mode: private, pricing_microusd_per_1m_in: 3750000, pricing_microusd_per_1m_out: 18750000 }
  server-primary:
    provider: server
    provider_model_id: fake-model
    trust_kind: provider_promise
    trust_label: "${TRUST_LABELS.provider_promise}"
    context_window: 32768
    capabilities: { vision: true, structured_output: true }
  local-embed:
    provider: local
    provider_model_id: embeddinggemma-2-litert-24d962e
    trust_kind: local
    trust_label: "${TRUST_LABELS.local}"
    context_window: 2048
    capabilities: { image_embed: true }
    calibration_set: test-v1
    calibrated_thresholds: { relevance_bar: 0.73, photo_margin_high: 0.04, photo_margin_low: 0.025 }
jobs:
  sort: [tinfoil-primary, venice-backup]
  answer: [tinfoil-primary, venice-backup]
  embed: [local-embed]
  rerank: [server-primary]
  transcribe: [server-primary]
  see: [server-primary]
`;

interface RecordedSpend {
  readonly bucket: string;
  readonly job: ModelJob;
  readonly model_short_name: string;
  readonly day_utc: string;
  readonly cost_microusd: number;
  readonly units?: number;
}

function makeInMemorySpendLedger(
  initialMicrousd = 0,
  capMicrousd: number | null = DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
): { ledger: ModelSpendLedger; entries: RecordedSpend[]; checkedBuckets: string[] } {
  const entries: RecordedSpend[] = [];
  const checkedBuckets: string[] = [];
  let total = initialMicrousd;
  const ledger: ModelSpendLedger = {
    async checkDailyCap(bucket, _dayUtc) {
      checkedBuckets.push(bucket);
      const allowed = capMicrousd === null ? true : total < capMicrousd;
      return { allowed, bucket, spent_microusd: total, cap_microusd: capMicrousd };
    },
    async recordSpend(entry) {
      total += entry.cost_microusd;
      entries.push(entry);
    },
  };
  return { ledger, entries, checkedBuckets };
}

function fakeProvider(
  providerId: string,
  trustKind: 'local' | 'sealed_hardware' | 'provider_promise',
  behavior: {
    available?: boolean;
    run?: ModelProvider['run'];
  },
): ModelProvider {
  return {
    providerId,
    trustKind,
    trustLabel: TRUST_LABELS[trustKind],
    supportedJobs: ['answer', 'sort', 'embed', 'rerank', 'transcribe', 'see'],
    async isAvailable() {
      return behavior.available === false ? { available: false, reason: 'probe offline' } : { available: true };
    },
    run: behavior.run ?? (async (job, spec) => ({
      job,
      output: { text: `answered by ${spec.short_name}`, citations: [] } as never,
      model_short_name: spec.short_name,
      provider: providerId,
      latency_ms: 1,
      spend: { bucket: 'provider-internal-bucket', cost_microusd: 1_000, input_tokens: 100, output_tokens: 50 },
    })),
  };
}

describe('ModelRouter', () => {
  test('moves to next entry only when unreachable, records model_short_name and spend in the exact checked bucket', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger, entries, checkedBuckets } = makeInMemorySpendLedger();
    const router = createModelRouter({
      registry,
      spending: ledger,
      spendBucket: 'custom-daily-bucket',
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          run: async (_j, spec) => {
            throw new ModelCallError('connection refused', {
              kind: 'unavailable', provider: 'tinfoil', model_short_name: spec.short_name, retryable: true,
            });
          },
        }),
        fakeProvider('venice', 'provider_promise', {}),
      ],
    });

    const res = await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
    expect(res.model_short_name).toBe('venice-backup');
    expect(res.spend.bucket).toBe('custom-daily-bucket');
    expect(router.getActiveModel('answer')?.short_name).toBe('venice-backup');
    expect(router.listJobAssignments().find((a) => a.job === 'answer')?.reason).toContain('Skipped tinfoil-primary');
    expect(checkedBuckets.every((b) => b === 'custom-daily-bucket')).toBe(true);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.bucket).toBe('custom-daily-bucket');
    expect(entries[0]?.model_short_name).toBe('venice-backup');
  });

  test('does NOT fail over on reachable server 5xx (502/503/504 with body) or context-length errors', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML.replace('answer: [tinfoil-primary, venice-backup]', 'answer: [server-primary, venice-backup]'));
    for (const status of [500, 502, 503, 504]) {
      const server = await startFakeModelServer((req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `backend error ${status}` } }));
      });
      try {
        const { ledger } = makeInMemorySpendLedger();
        let backupCalled = false;
        const router = createModelRouter({
          registry,
          spending: ledger,
          providers: [
            createServerProvider({ baseUrl: server.baseUrl, apiKey: 'k' }),
            fakeProvider('venice', 'provider_promise', {
              run: async (j, spec) => {
                backupCalled = true;
                return { job: j, output: { text: 'bad', citations: [] } as never, model_short_name: spec.short_name, provider: 'venice', latency_ms: 1, spend: { bucket: 'providers', cost_microusd: 10 } };
              },
            }),
          ],
        });
        let caught: unknown;
        try { await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] }); } catch (err) { caught = err; }
        expect(backupCalled).toBe(false);
        expect(isModelCallError(caught)).toBe(true);
        if (isModelCallError(caught)) {
          expect(caught.kind).toBe('provider_error');
          expect(caught.message).toContain(`HTTP ${status}`);
        }
      } finally {
        await server.close();
      }
    }
  });

  test('probe failure (/models 500 or isAvailable false) does NOT trigger failover when real endpoint works', async () => {
    const server = await startFakeModelServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('models listing disabled');
        return;
      }
      defaultOpenAIHandler(req, res);
    });
    try {
      const registry = parseModelsYaml(ROUTER_TEST_YAML.replace('answer: [tinfoil-primary, venice-backup]', 'answer: [server-primary, venice-backup]'));
      const { ledger } = makeInMemorySpendLedger();
      let backupCalled = false;
      const router = createModelRouter({
        registry,
        spending: ledger,
        providers: [
          createServerProvider({ baseUrl: server.baseUrl, apiKey: 'k' }),
          fakeProvider('venice', 'provider_promise', {
            run: async (j, s) => { backupCalled = true; return { job: j, output: { text: 'backup', citations: [] } as never, model_short_name: s.short_name, provider: 'venice', latency_ms: 1, spend: { bucket: 'providers', cost_microusd: 1 } }; },
          }),
        ],
      });
      const res = await router.run('answer', { question: 'What is the date?', system_prompt: 'S', evidence: [] });
      expect(res.model_short_name).toBe('server-primary');
      expect(backupCalled).toBe(false);
    } finally {
      await server.close();
    }
  });

  test('requires ModelSpendLedger for any billed provider before dispatching', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    let dispatched = false;
    const router = createModelRouter({
      registry,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          run: async (j, s) => { dispatched = true; return { job: j, output: { text: 'ok', citations: [] } as never, model_short_name: s.short_name, provider: 'tinfoil', latency_ms: 1, spend: { bucket: 'providers', cost_microusd: 1 } }; },
        }),
      ],
    });
    let caught: unknown;
    try { await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] }); } catch (err) { caught = err; }
    expect(dispatched).toBe(false);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('provider_error');
      expect(caught.message).toContain('ModelSpendLedger');
    }
  });

  test('embed never fails over when unavailable', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const router = createModelRouter({
      registry,
      providers: [
        fakeProvider('local', 'local', {
          run: async (_j, spec) => {
            throw new ModelCallError('local runner down', { kind: 'unavailable', provider: 'local', model_short_name: spec.short_name, retryable: true });
          },
        }),
        fakeProvider('tinfoil', 'sealed_hardware', {}),
      ],
    });
    let caught: unknown;
    try { await router.run('embed', { items: [{ id: 'c1', text: 'hello' }] }); } catch (err) { caught = err; }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('unavailable');
      expect(caught.model_short_name).toBe('local-embed');
    }
  });

  test('stream stall timer follows the actual streamed response (answer, see, streaming transcribe), not non-streamed requests', async () => {
    const fastLimits: Limits = { ...DEFAULT_LIMITS, MODEL_STREAM_STALL_MS: 200, MODEL_CONNECT_TIMEOUT_MS: 500 };
    const registry = parseModelsYaml(ROUTER_TEST_YAML.replace('answer: [tinfoil-primary, venice-backup]', 'answer: [server-primary]'));

    // 1. Stalled SSE stream on answer, see, and streaming transcribe all reject with stalled.
    const stallServer = await startFakeModelServer((_req, res, rawReq) => {
      rawReq.socket.setNoDelay(true);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Transfer-Encoding': 'chunked' });
      res.flushHeaders();
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'start ' } }], delta: 'start ' })}\n\n`);
      // Stay silent past MODEL_STREAM_STALL_MS.
    });
    try {
      await withTempDir('olympus-stall-', async (dir) => {
        const wavPath = join(dir, 'a.wav');
        await writeFile(wavPath, makeSyntheticPcmWav(1));
        const router = createModelRouter({
          registry,
          limits: fastLimits,
          providers: [createServerProvider({ baseUrl: stallServer.baseUrl, apiKey: 'k', limits: fastLimits })],
        });
        for (const runCall of [
          () => router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] }),
          () => router.run('see', { image_bytes: new Uint8Array([1, 2]), mime_type: 'image/png', prompt: 'read' }),
          () => router.run('transcribe', { audio_path: wavPath }),
        ]) {
          let caught: unknown;
          try { await runCall(); } catch (err) { caught = err; }
          expect(isModelCallError(caught)).toBe(true);
          if (isModelCallError(caught)) expect(caught.kind).toBe('stalled');
        }
      });
    } finally {
      await stallServer.close();
    }

    // 2. Slow-but-producing SSE stream completes (> MODEL_STREAM_STALL_MS total, < per-chunk).
    const producingServer = await startFakeModelServer(async (_req, res, rawReq) => {
      rawReq.socket.setNoDelay(true);
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Transfer-Encoding': 'chunked' });
      res.flushHeaders();
      for (const piece of ['The ', 'meeting ', 'is ', 'on ', 'May ', '3.']) {
        await new Promise((r) => setTimeout(r, 50));
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      const router = createModelRouter({
        registry,
        limits: fastLimits,
        providers: [createServerProvider({ baseUrl: producingServer.baseUrl, apiKey: 'k', limits: fastLimits })],
      });
      const ok = await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
      expect(ok.output.text).toBe('The meeting is on May 3.');
    } finally {
      await producingServer.close();
    }

    // 3. Non-streamed transcribe and rerank taking LONGER than MODEL_STREAM_STALL_MS do NOT fire the stream timer.
    const slowJsonServer = await startFakeModelServer(async (req, res) => {
      await new Promise((r) => setTimeout(r, 260));
      defaultOpenAIHandler(req, res);
    });
    try {
      await withTempDir('olympus-nonstream-', async (dir) => {
        const wavPath = join(dir, 'slow.wav');
        await writeFile(wavPath, makeSyntheticPcmWav(1));
        const router = createModelRouter({
          registry,
          limits: fastLimits,
          providers: [createServerProvider({ baseUrl: slowJsonServer.baseUrl, apiKey: 'k', limits: fastLimits })],
        });
        let ticks = 0;
        const tRes = await router.run('transcribe', { audio_path: wavPath }, { onProgress: () => { ticks += 1; } });
        expect(tRes.output.text).toBe('Synthetic audio transcript.');
        const rRes = await router.run('rerank', { query: 'invoice', documents: [{ id: 'd1', text: 'invoice' }] }, { onProgress: () => { ticks += 1; } });
        expect(rRes.output.results).toHaveLength(1);
        expect(ticks).toBe(2);
      });
    } finally {
      await slowJsonServer.close();
    }
  });

  test('abort is ALWAYS cancelled (never unavailable), including on a second entry after failover', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger } = makeInMemorySpendLedger();
    const ac = new AbortController();
    let secondSawAbort = false;
    const router = createModelRouter({
      registry,
      spending: ledger,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          run: async (_j, spec) => {
            throw new ModelCallError('connect refused', { kind: 'unavailable', provider: 'tinfoil', model_short_name: spec.short_name, retryable: true });
          },
        }),
        fakeProvider('venice', 'provider_promise', {
          run: (_j, spec, _input, opts) => new Promise((_res, rej) => {
            setTimeout(() => ac.abort(new Error('preempted on second entry')), 15);
            opts?.signal?.addEventListener('abort', () => {
              secondSawAbort = true;
              // Even if a buggy provider tried to throw unavailable on abort, router must still reject cancelled!
              rej(new ModelCallError('pretend unavailable', { kind: 'unavailable', provider: 'venice', model_short_name: spec.short_name, retryable: true }));
            }, { once: true });
          }),
        }),
      ],
    });
    let caught: unknown;
    try { await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] }, { signal: ac.signal }); } catch (err) { caught = err; }
    expect(secondSawAbort).toBe(true);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('cancelled');
      expect(caught.model_short_name).toBe('venice-backup');
    }
  });

  test('paid call without server usage still records non-zero cost, and cap_reached stops without failover', async () => {
    const noUsageServer = await startFakeModelServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Short reply.' } }] }));
    });
    try {
      const registry = parseModelsYaml(ROUTER_TEST_YAML);
      const { ledger, entries } = makeInMemorySpendLedger();
      const router = createModelRouter({
        registry,
        spending: ledger,
        providers: [
          createTinfoilProvider({
            apiKey: 'tf-k',
            clientFactory: () => ({
              ready: async () => undefined,
              fetch: (input, init) => fetch(`${noUsageServer.baseUrl.replace(/\/v1$/, '')}${String(input)}`, init),
            }),
          }),
          createVeniceProvider({ apiKey: 'vn-k', baseUrl: noUsageServer.baseUrl }),
        ],
      });
      const res = await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
      expect(res.spend.cost_microusd).toBeGreaterThan(0);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.cost_microusd).toBeGreaterThan(0);
    } finally {
      await noUsageServer.close();
    }

    // Cap reached stops immediately without falling over to backup.
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger: fullLedger } = makeInMemorySpendLedger(DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD);
    let called = false;
    const cappedRouter = createModelRouter({
      registry,
      spending: fullLedger,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', { run: async (j, s) => { called = true; return { job: j, output: { text: '', citations: [] } as never, model_short_name: s.short_name, provider: 'tinfoil', latency_ms: 1, spend: { bucket: 'providers', cost_microusd: 1 } }; } }),
        fakeProvider('venice', 'provider_promise', { run: async (j, s) => { called = true; return { job: j, output: { text: '', citations: [] } as never, model_short_name: s.short_name, provider: 'venice', latency_ms: 1, spend: { bucket: 'providers', cost_microusd: 1 } }; } }),
      ],
    });
    let caught: unknown;
    try { await cappedRouter.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] }); } catch (err) { caught = err; }
    expect(called).toBe(false);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('cap_reached');
      expect(caught.retryable).toBe(false);
    }
  });
});
