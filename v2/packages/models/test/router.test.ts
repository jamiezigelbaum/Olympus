// Router tests: load-time key exclusion & ledger checks, preflight-only failover,
// abort->cancelled, cap enforcement, and stream-only stall timers.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  DEFAULT_LIMITS,
  ModelCallError,
  isModelCallError,
  type EmbedJobInput,
  type Limits,
  type ModelJob,
  type ModelProvider,
  type ModelSpendLedger,
} from '@olympus/memory-core';
import { describe, expect, test, withTempDir } from '../../../testkit.ts';
import {
  createLocalProvider,
  createModelRouter,
  createServerProvider,
  createTinfoilProvider,
  createVeniceProvider,
  LocalRunnerSupervisor,
  ModelsConfigError,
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
    provider_model_id: fake-model
    trust_kind: provider_promise
    trust_label: "${TRUST_LABELS.provider_promise}"
    context_window: 131072
    capabilities: { vision: true, structured_output: true }
    quirks: { pricing_microusd_per_1m_in: 3750000, pricing_microusd_per_1m_out: 18750000 }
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
    quirks:
      runner: embed-stdio
      dimension: 768
      vision_tokens_per_image: 140
      max_input_length: 2048
      min_input_length: 128
      max_image_bytes: 16777216
      num_threads: 2
      activation_data_type: float32
      overflow_strategy: chunk_and_average
      normalize: true
      min_log_level: 4
      query_prefix: "query: "
      document_prefix: "document: "
      device_order:
        - device: cpu
          vision: true
      download:
        name: fixture-embed.litertlm
        url: "https://example.test/fixture-embed.litertlm"
        bytes: 1
        sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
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
  behavior: { available?: boolean; run?: ModelProvider['run'] },
): ModelProvider {
  return {
    providerId,
    trustKind,
    trustLabel: TRUST_LABELS[trustKind],
    supportedJobs: ['answer', 'sort', 'embed', 'rerank', 'transcribe', 'see'],
    async isAvailable() {
      return behavior.available === false
        ? { available: false, reason: 'probe offline' }
        : { available: true };
    },
    run:
      behavior.run ??
      (async (job, spec) => ({
        job,
        output: { text: `answered by ${spec.short_name}`, citations: [] } as never,
        model_short_name: spec.short_name,
        provider: providerId,
        latency_ms: 1,
        spend: {
          bucket: 'custom-daily-bucket',
          cost_microusd: 1_000,
          input_tokens: 100,
          output_tokens: 50,
        },
      })),
  };
}

describe('ModelRouter', () => {
  test('moves to next entry when preflight is unavailable and meters billed backup into the exact checked bucket', async () => {
    const veniceSrv = await startFakeModelServer();
    try {
      const registry = parseModelsYaml(ROUTER_TEST_YAML);
      const { ledger, entries, checkedBuckets } = makeInMemorySpendLedger();
      const fastLimits: Limits = { ...DEFAULT_LIMITS, MODEL_CONNECT_TIMEOUT_MS: 80 };
      const router = createModelRouter({
        registry,
        limits: fastLimits,
        spending: ledger,
        spendBucket: 'custom-daily-bucket',
        providers: [
          createTinfoilProvider({
            apiKey: 'tf-key',
            limits: fastLimits,
            clientFactory: () => ({
              ready: () => new Promise(() => undefined),
              fetch: async () => new Response('{}'),
            }),
          }),
          createVeniceProvider({
            apiKey: 'vn-key',
            baseUrl: veniceSrv.baseUrl,
            limits: fastLimits,
          }),
        ],
      });

      const res = await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
      expect(res.model_short_name).toBe('venice-backup');
      expect(res.spend.bucket).toBe('custom-daily-bucket');
      expect(router.getActiveModel('answer')?.short_name).toBe('venice-backup');
      expect(router.listJobAssignments().find((a) => a.job === 'answer')?.reason).toContain(
        'Skipped kimi-k3-1-pro',
      );
      expect(checkedBuckets).toEqual(['custom-daily-bucket', 'custom-daily-bucket']);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.bucket).toBe('custom-daily-bucket');
      expect(entries[0]?.model_short_name).toBe('venice-backup');
    } finally {
      await veniceSrv.close();
    }
  });

  test('entries whose provider has no key are excluded from the chain at load with the reason in assignments', async () => {
    const server = await startFakeModelServer();
    try {
      const registry = parseModelsYaml(
        ROUTER_TEST_YAML.replace(
          'answer: [tinfoil-primary, venice-backup]',
          'answer: [tinfoil-primary, server-primary]',
        ),
      );
      const router = createModelRouter({
        registry,
        limits: DEFAULT_LIMITS,
        providers: [
          createTinfoilProvider({ apiKey: '', limits: DEFAULT_LIMITS }),
          createServerProvider({ baseUrl: server.baseUrl, apiKey: 'k', limits: DEFAULT_LIMITS }),
        ],
      });

      const answerAssignment = router.listJobAssignments().find((a) => a.job === 'answer');
      expect(answerAssignment?.chain.map((s) => s.short_name)).toEqual(['server-primary']);
      expect(answerAssignment?.active?.short_name).toBe('server-primary');
      expect(answerAssignment?.reason).toContain('tinfoil-primary');
      expect(answerAssignment?.reason).toContain('No Tinfoil API key configured');

      const res = await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
      expect(res.model_short_name).toBe('server-primary');
    } finally {
      await server.close();
    }
  });

  test('refuses a configured billed provider with no ModelSpendLedger at load', () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    let caught: unknown;
    try {
      createModelRouter({
        registry,
        limits: DEFAULT_LIMITS,
        providers: [
          createTinfoilProvider({
            apiKey: 'tf-key',
            limits: DEFAULT_LIMITS,
            clientFactory: () => ({
              ready: async () => undefined,
              fetch: async () => new Response('{}'),
            }),
          }),
        ],
      });
    } catch (err) {
      caught = err;
    }
    expect(caught instanceof ModelsConfigError).toBe(true);
    expect((caught as Error).message).toContain('ModelSpendLedger');
  });

  test('does NOT fail over on reachable server 5xx and re-preflights next call after a dropped content socket', async () => {
    const registry = parseModelsYaml(
      ROUTER_TEST_YAML.replace(
        'answer: [tinfoil-primary, venice-backup]',
        'answer: [server-primary, venice-backup]',
      ),
    );
    for (const status of [500, 502, 503, 504]) {
      const server = await startFakeModelServer((_req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `backend error ${status}` } }));
      });
      try {
        const { ledger } = makeInMemorySpendLedger();
        let backupCalled = false;
        const router = createModelRouter({
          registry,
          limits: DEFAULT_LIMITS,
          spending: ledger,
          providers: [
            createServerProvider({ baseUrl: server.baseUrl, apiKey: 'k', limits: DEFAULT_LIMITS }),
            fakeProvider('venice', 'provider_promise', {
              run: async (j, spec) => {
                backupCalled = true;
                return {
                  job: j,
                  output: { text: 'bad', citations: [] } as never,
                  model_short_name: spec.short_name,
                  provider: 'venice',
                  latency_ms: 1,
                  spend: { bucket: 'providers', cost_microusd: 10 },
                };
              },
            }),
          ],
        });
        let caught: unknown;
        try {
          await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
        } catch (err) {
          caught = err;
        }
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

    // Drop on call 1 resets state to unknown; call 2 re-runs preflight and fails over when preflight dies.
    let phase = 1;
    const flaky = await startFakeModelServer((req, res, rawReq) => {
      if (req.method === 'GET') {
        if (phase === 1) {
          res.writeHead(200);
          res.end('{}');
        } else {
          rawReq.socket.destroy();
        }
        return;
      }
      rawReq.socket.destroy();
    });
    const backup = await startFakeModelServer();
    try {
      const fastLimits: Limits = { ...DEFAULT_LIMITS, MODEL_CONNECT_TIMEOUT_MS: 100 };
      const { ledger } = makeInMemorySpendLedger();
      const router = createModelRouter({
        registry,
        limits: fastLimits,
        spending: ledger,
        providers: [
          createServerProvider({ baseUrl: flaky.baseUrl, apiKey: 'k', limits: fastLimits }),
          createVeniceProvider({ baseUrl: backup.baseUrl, apiKey: 'k', limits: fastLimits }),
        ],
      });
      let firstErr: unknown;
      try {
        await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
      } catch (err) {
        firstErr = err;
      }
      expect(
        isModelCallError(firstErr) && firstErr.kind === 'provider_error' && firstErr.retryable,
      ).toBe(true);
      expect(backup.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

      phase = 2;
      const retryRes = await router.run('answer', {
        question: 'Q?',
        system_prompt: 'S',
        evidence: [],
      });
      expect(retryRes.model_short_name).toBe('venice-backup');
      expect(flaky.requests.filter((r) => r.method === 'GET').length).toBeGreaterThanOrEqual(2);
    } finally {
      await flaky.close();
      await backup.close();
    }
  });

  test('server HTTP 500 on /models preflight still counts as reachable and succeeds on content', async () => {
    const server = await startFakeModelServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('models listing disabled');
        return;
      }
      defaultOpenAIHandler(req, res);
    });
    try {
      const registry = parseModelsYaml(
        ROUTER_TEST_YAML.replace(
          'answer: [tinfoil-primary, venice-backup]',
          'answer: [server-primary, venice-backup]',
        ),
      );
      const { ledger } = makeInMemorySpendLedger();
      let backupCalled = false;
      const router = createModelRouter({
        registry,
        limits: DEFAULT_LIMITS,
        spending: ledger,
        providers: [
          createServerProvider({ baseUrl: server.baseUrl, apiKey: 'k', limits: DEFAULT_LIMITS }),
          fakeProvider('venice', 'provider_promise', {
            run: async (j, s) => {
              backupCalled = true;
              return {
                job: j,
                output: { text: 'backup', citations: [] } as never,
                model_short_name: s.short_name,
                provider: 'venice',
                latency_ms: 1,
                spend: { bucket: 'providers', cost_microusd: 1 },
              };
            },
          }),
        ],
      });
      const res = await router.run('answer', {
        question: 'What is the date?',
        system_prompt: 'S',
        evidence: [],
      });
      expect(res.model_short_name).toBe('server-primary');
      expect(backupCalled).toBe(false);
    } finally {
      await server.close();
    }
  });

  test('embed never fails over when unavailable', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger } = makeInMemorySpendLedger();
    const router = createModelRouter({
      registry,
      limits: DEFAULT_LIMITS,
      spending: ledger,
      providers: [
        fakeProvider('local', 'local', {
          run: async (_j, spec) => {
            throw new ModelCallError('local runner down', {
              kind: 'unavailable',
              provider: 'local',
              model_short_name: spec.short_name,
              retryable: true,
            });
          },
        }),
        fakeProvider('tinfoil', 'sealed_hardware', {}),
      ],
    });
    let caught: unknown;
    try {
      await router.run('embed', { items: [{ id: 'c1', task: 'document', text: 'hello' }] });
    } catch (err) {
      caught = err;
    }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('unavailable');
      expect(caught.model_short_name).toBe('local-embed');
    }
  });

  test('stream stall timer fires only on event streams, never on non-streamed JSON replies', async () => {
    const fastLimits: Limits = {
      ...DEFAULT_LIMITS,
      MODEL_STREAM_STALL_MS: 180,
      MODEL_CONNECT_TIMEOUT_MS: 500,
    };
    const registry = parseModelsYaml(
      ROUTER_TEST_YAML.replace(
        'answer: [tinfoil-primary, venice-backup]',
        'answer: [server-primary]',
      ),
    );

    const stallServer = await startFakeModelServer((req, res, rawReq) => {
      if (req.method === 'GET') {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      rawReq.socket.setNoDelay(true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Transfer-Encoding': 'chunked',
      });
      res.flushHeaders();
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'start ' } }], delta: 'start ' })}\n\n`,
      );
    });
    try {
      await withTempDir('olympus-stall-', async (dir) => {
        const wavPath = join(dir, 'a.wav');
        await writeFile(wavPath, makeSyntheticPcmWav(1, 16000));
        const router = createModelRouter({
          registry,
          limits: fastLimits,
          providers: [
            createServerProvider({ baseUrl: stallServer.baseUrl, apiKey: 'k', limits: fastLimits }),
          ],
        });
        for (const runCall of [
          () => router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] }),
          () =>
            router.run('see', {
              image_bytes: new Uint8Array([1, 2]),
              mime_type: 'image/png',
              prompt: 'read',
            }),
          () => router.run('transcribe', { audio_path: wavPath }),
        ]) {
          let caught: unknown;
          try {
            await runCall();
          } catch (err) {
            caught = err;
          }
          expect(isModelCallError(caught)).toBe(true);
          if (isModelCallError(caught)) expect(caught.kind).toBe('stalled');
        }
      });
    } finally {
      await stallServer.close();
    }

    const producingServer = await startFakeModelServer(async (req, res, rawReq) => {
      if (req.method === 'GET') {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      rawReq.socket.setNoDelay(true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Transfer-Encoding': 'chunked',
      });
      res.flushHeaders();
      for (const piece of ['The ', 'meeting ', 'is ', 'on ', 'May ', '3.']) {
        await new Promise((r) => setTimeout(r, 45));
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
    try {
      const router = createModelRouter({
        registry,
        limits: fastLimits,
        providers: [
          createServerProvider({
            baseUrl: producingServer.baseUrl,
            apiKey: 'k',
            limits: fastLimits,
          }),
        ],
      });
      const ok = await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
      expect(ok.output.text).toBe('The meeting is on May 3.');
    } finally {
      await producingServer.close();
    }

    const slowJsonServer = await startFakeModelServer(async (req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200);
        res.end('{}');
        return;
      }
      await new Promise((r) => setTimeout(r, 240));
      defaultOpenAIHandler(req, res);
    });
    try {
      await withTempDir('olympus-nonstream-', async (dir) => {
        const wavPath = join(dir, 'slow.wav');
        await writeFile(wavPath, makeSyntheticPcmWav(1, 16000));
        const router = createModelRouter({
          registry,
          limits: fastLimits,
          providers: [
            createServerProvider({
              baseUrl: slowJsonServer.baseUrl,
              apiKey: 'k',
              limits: fastLimits,
            }),
          ],
        });
        let ticks = 0;
        const tRes = await router.run(
          'transcribe',
          { audio_path: wavPath },
          {
            onProgress: () => {
              ticks += 1;
            },
          },
        );
        expect(tRes.output.text).toBe('Synthetic audio transcript.');
        const rRes = await router.run(
          'rerank',
          { query: 'invoice', documents: [{ id: 'd1', text: 'invoice' }] },
          {
            onProgress: () => {
              ticks += 1;
            },
          },
        );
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
      limits: DEFAULT_LIMITS,
      spending: ledger,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          run: async (_j, spec) => {
            throw new ModelCallError('connect refused', {
              kind: 'unavailable',
              provider: 'tinfoil',
              model_short_name: spec.short_name,
              retryable: true,
            });
          },
        }),
        fakeProvider('venice', 'provider_promise', {
          run: (_j, spec, _input, opts) =>
            new Promise((_res, rej) => {
              setTimeout(() => ac.abort(new Error('preempted on second entry')), 15);
              opts?.signal?.addEventListener(
                'abort',
                () => {
                  secondSawAbort = true;
                  rej(
                    new ModelCallError('pretend unavailable', {
                      kind: 'unavailable',
                      provider: 'venice',
                      model_short_name: spec.short_name,
                      retryable: true,
                    }),
                  );
                },
                { once: true },
              );
            }),
        }),
      ],
    });
    let caught: unknown;
    try {
      await router.run(
        'answer',
        { question: 'Q?', system_prompt: 'S', evidence: [] },
        { signal: ac.signal },
      );
    } catch (err) {
      caught = err;
    }
    expect(secondSawAbort).toBe(true);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('cancelled');
      expect(caught.model_short_name).toBe('venice-backup');
    }
  });

  test('paid call without server usage records non-zero cost, and cap_reached stops without failover', async () => {
    const noUsageServer = await startFakeModelServer((req, res) => {
      if (req.method === 'GET') {
        defaultOpenAIHandler(req, res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Short reply.' } }] }));
    });
    try {
      const registry = parseModelsYaml(ROUTER_TEST_YAML);
      const { ledger, entries } = makeInMemorySpendLedger();
      const router = createModelRouter({
        registry,
        limits: DEFAULT_LIMITS,
        spending: ledger,
        providers: [
          createTinfoilProvider({
            apiKey: 'tf-k',
            limits: DEFAULT_LIMITS,
            clientFactory: () => ({
              ready: async () => undefined,
              fetch: (input, init) =>
                fetch(`${noUsageServer.baseUrl.replace(/\/v1$/, '')}${String(input)}`, init),
            }),
          }),
          createVeniceProvider({
            apiKey: 'vn-k',
            baseUrl: noUsageServer.baseUrl,
            limits: DEFAULT_LIMITS,
          }),
        ],
      });
      const res = await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
      expect(res.spend.cost_microusd).toBeGreaterThan(0);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.cost_microusd).toBeGreaterThan(0);

      // Cap reached stops immediately before sending without falling over to backup.
      const { ledger: fullLedger } = makeInMemorySpendLedger(
        DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD,
      );
      const postsBefore = noUsageServer.requests.filter((r) => r.method === 'POST').length;
      const cappedRouter = createModelRouter({
        registry,
        limits: DEFAULT_LIMITS,
        spending: fullLedger,
        providers: [
          createTinfoilProvider({
            apiKey: 'tf-k',
            limits: DEFAULT_LIMITS,
            clientFactory: () => ({
              ready: async () => undefined,
              fetch: (input, init) =>
                fetch(`${noUsageServer.baseUrl.replace(/\/v1$/, '')}${String(input)}`, init),
            }),
          }),
          createVeniceProvider({
            apiKey: 'vn-k',
            baseUrl: noUsageServer.baseUrl,
            limits: DEFAULT_LIMITS,
          }),
        ],
      });
      let caught: unknown;
      try {
        await cappedRouter.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
      } catch (err) {
        caught = err;
      }
      expect(noUsageServer.requests.filter((r) => r.method === 'POST').length).toBe(postsBefore);
      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) {
        expect(caught.kind).toBe('cap_reached');
        expect(caught.retryable).toBe(false);
      }
    } finally {
      await noUsageServer.close();
    }
  });

  test('embed-stdio stall watchdog terminates a wedged helper and recovers on the next call', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const stallLimits = { ...DEFAULT_LIMITS, HELPER_COMMAND_STALL_MS: 80 };
    let spawns = 0;
    let stops = 0;
    const supervisor = new LocalRunnerSupervisor({
      limits: stallLimits,
      modelPathResolver: () => '/tmp/unused.litertlm',
      runners: {
        'embed-stdio': async () => {
          spawns += 1;
          const spawnNum = spawns;
          let alive = true;
          return {
            kind: 'embed-stdio',
            isAlive: () => alive,
            embed(input: EmbedJobInput, signal?: AbortSignal) {
              if (spawnNum === 1) {
                // Simulate a wedged embed-helper that never responds until aborted.
                return new Promise((_res, rej) => {
                  signal?.addEventListener('abort', () => rej(new Error('aborted')), {
                    once: true,
                  });
                });
              }
              return Promise.resolve({
                vectors: input.items.map((item) => ({
                  id: item.id,
                  vector: new Float32Array(768),
                  dim: 768,
                })),
              });
            },
            async stop() {
              alive = false;
              stops += 1;
            },
          };
        },
      },
    });
    const router = createModelRouter({
      registry,
      limits: stallLimits,
      providers: [createLocalProvider({ supervisor, limits: stallLimits })],
    });

    let caught: unknown;
    try {
      await router.run('embed', { items: [{ id: 'c1', text: 'hello', task: 'document' }] });
    } catch (err) {
      caught = err;
    }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('stalled');
      expect(caught.retryable).toBe(true);
    }
    expect(stops).toBe(1);

    // Subsequent embed call spawns a fresh helper and succeeds.
    const ok = await router.run('embed', {
      items: [{ id: 'c2', text: 'world', task: 'document' }],
    });
    expect(spawns).toBe(2);
    expect(ok.output.vectors).toHaveLength(1);
    expect(ok.output.vectors[0]!.id).toBe('c2');
    await supervisor.stopAll();
  });
});
