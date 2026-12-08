// Router tests: reachability failover, no failover on model errors or embed, stream stall vs non-stream jobs, abort, ModelSpendLedger cap.

import {
  DEFAULT_LIMITS, ModelCallError, isModelCallError,
  type Limits, type ModelJob, type ModelProvider, type ModelSpec, type ModelSpendLedger,
} from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import { createModelRouter, parseModelsYaml, TRUST_LABELS } from '../src/index.ts';

const ROUTER_TEST_YAML = `
models:
  tinfoil-primary:
    provider: tinfoil
    provider_model_id: kimi-k3-1-pro
    trust_kind: sealed_hardware
    trust_label: "${TRUST_LABELS.sealed_hardware}"
    context_window: 131072
    capabilities: { vision: true, structured_output: true }
  venice-backup:
    provider: venice
    provider_model_id: kimi-k3
    trust_kind: provider_promise
    trust_label: "${TRUST_LABELS.provider_promise}"
    context_window: 131072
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
  rerank: [tinfoil-primary]
  transcribe: [tinfoil-primary]
  see: [tinfoil-primary]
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
): { ledger: ModelSpendLedger; entries: RecordedSpend[] } {
  const entries: RecordedSpend[] = [];
  let total = initialMicrousd;
  const ledger: ModelSpendLedger = {
    async checkDailyCap(bucket, _dayUtc) {
      const allowed = capMicrousd === null ? true : total < capMicrousd;
      return { allowed, bucket, spent_microusd: total, cap_microusd: capMicrousd };
    },
    async recordSpend(entry) {
      total += entry.cost_microusd;
      entries.push(entry);
    },
  };
  return { ledger, entries };
}

function fakeProvider(
  providerId: string,
  trustKind: 'local' | 'sealed_hardware' | 'provider_promise',
  behavior: {
    available?: boolean | ((spec: ModelSpec) => Promise<{ available: boolean; reason?: string }>);
    run?: ModelProvider['run'];
  },
): ModelProvider {
  return {
    providerId,
    trustKind,
    trustLabel: TRUST_LABELS[trustKind],
    supportedJobs: ['answer', 'sort', 'embed', 'rerank', 'transcribe', 'see'],
    async isAvailable(spec) {
      if (typeof behavior.available === 'function') return behavior.available(spec);
      return behavior.available === false ? { available: false, reason: 'offline' } : { available: true };
    },
    run: behavior.run ?? (async (job, spec) => ({
      job,
      output: { text: `answered by ${spec.short_name}`, citations: [] } as never,
      model_short_name: spec.short_name,
      provider: providerId,
      latency_ms: 1,
      spend: { bucket: 'providers', cost_microusd: 1_000, input_tokens: 100, output_tokens: 50 },
    })),
  };
}

describe('ModelRouter', () => {
  test('moves to next entry only when unreachable, records model_short_name and spend via ModelSpendLedger', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger, entries } = makeInMemorySpendLedger();
    const router = createModelRouter({
      registry,
      spending: ledger,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          available: true,
          run: async (_j, spec) => {
            throw new ModelCallError('connection refused', {
              kind: 'unavailable', provider: 'tinfoil', model_short_name: spec.short_name, retryable: true,
            });
          },
        }),
        fakeProvider('venice', 'provider_promise', { available: true }),
      ],
    });

    const res = await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
    expect(res.model_short_name).toBe('venice-backup');
    expect(router.getActiveModel('answer')?.short_name).toBe('venice-backup');
    const assignment = router.listJobAssignments().find((a) => a.job === 'answer');
    expect(assignment?.reason).toContain('Skipped tinfoil-primary');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.model_short_name).toBe('venice-backup');
  });

  test('does NOT move to next entry on model/context-length error and records billed failure spend', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger, entries } = makeInMemorySpendLedger();
    let backupCalled = false;
    const router = createModelRouter({
      registry,
      spending: ledger,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          run: async (_j, spec) => {
            throw new ModelCallError('context_length_exceeded', {
              kind: 'provider_error', provider: 'tinfoil', model_short_name: spec.short_name, retryable: false,
              spend: { bucket: 'providers', cost_microusd: 250, input_tokens: 50 },
            });
          },
        }),
        fakeProvider('venice', 'provider_promise', {
          run: async (j, spec) => {
            backupCalled = true;
            return { job: j, output: { text: 'bad', citations: [] } as never, model_short_name: spec.short_name, provider: 'venice', latency_ms: 1, spend: { bucket: 'providers', cost_microusd: 0 } };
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
    if (isModelCallError(caught)) expect(caught.kind).toBe('provider_error');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.cost_microusd).toBe(250);
  });

  test('embed never fails over when unavailable', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const router = createModelRouter({
      registry,
      providers: [
        fakeProvider('local', 'local', { available: false }),
        fakeProvider('tinfoil', 'sealed_hardware', { available: true }),
      ],
    });
    let caught: unknown;
    try {
      await router.run('embed', { items: [{ id: 'c1', text: 'hello' }] });
    } catch (err) {
      caught = err;
    }
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('unavailable');
      expect(caught.model_short_name).toBe('local-embed');
    }
  });

  test('stalled stream fires stall timer on sort/answer, while slow producing stream completes', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const fastLimits: Limits = { ...DEFAULT_LIMITS, MODEL_STREAM_STALL_MS: 70, MODEL_CONNECT_TIMEOUT_MS: 200 };

    // Case 1: silent stream stalls.
    const stalledRouter = createModelRouter({
      registry,
      limits: fastLimits,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          run: (_j, _spec, _input, opts) => new Promise((_res, rej) => {
            opts?.signal?.addEventListener('abort', () => rej(opts.signal?.reason), { once: true });
          }),
        }),
      ],
    });
    let stallCaught: unknown;
    try {
      await stalledRouter.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
    } catch (err) {
      stallCaught = err;
    }
    expect(isModelCallError(stallCaught)).toBe(true);
    if (isModelCallError(stallCaught)) {
      expect(stallCaught.kind).toBe('stalled');
      expect(stallCaught.message).toContain('answer');
      expect(stallCaught.message).toContain('tinfoil-primary');
    }

    // Case 2: slow stream that emits progress every 25ms for 125ms (> 70ms stall window) succeeds.
    const producingRouter = createModelRouter({
      registry,
      limits: fastLimits,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          run: async (job, spec, _input, opts) => {
            for (let step = 0; step < 5; step += 1) {
              await new Promise((r) => setTimeout(r, 25));
              opts?.onProgress?.();
            }
            return {
              job,
              output: { text: 'streamed completely', citations: [] } as never,
              model_short_name: spec.short_name,
              provider: 'tinfoil',
              latency_ms: 125,
              spend: { bucket: 'providers', cost_microusd: 0 },
            };
          },
        }),
      ],
    });
    const ok = await producingRouter.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
    expect(ok.output.text).toBe('streamed completely');
  });

  test('does NOT apply MODEL_STREAM_STALL_MS to non-streaming jobs (embed, rerank, transcribe, see) and forwards onProgress', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const tightLimits: Limits = { ...DEFAULT_LIMITS, MODEL_STREAM_STALL_MS: 35, MODEL_CONNECT_TIMEOUT_MS: 200 };
    const slowNonStreamRun: ModelProvider['run'] = async (job, spec, _input, opts) => {
      // Takes longer than MODEL_STREAM_STALL_MS (35ms) before reporting batch progress.
      await new Promise((r) => setTimeout(r, 80));
      opts?.onProgress?.();
      const output =
        job === 'embed' ? { vectors: [{ id: 'c1', vector: new Float32Array([1]), dim: 1 }] } :
        job === 'rerank' ? { results: [{ id: 'd1', score: 0.9 }] } :
        { text: `ok-${job}` };
      return { job, output: output as never, model_short_name: spec.short_name, provider: spec.provider, latency_ms: 80, spend: { bucket: 'providers', cost_microusd: 0 } };
    };
    const router = createModelRouter({
      registry,
      limits: tightLimits,
      providers: [
        fakeProvider('local', 'local', { run: slowNonStreamRun }),
        fakeProvider('tinfoil', 'sealed_hardware', { run: slowNonStreamRun }),
      ],
    });

    let progressTicks = 0;
    const onProgress = (): void => { progressTicks += 1; };
    const embedRes = await router.run('embed', { items: [{ id: 'c1', text: 'hi' }] }, { onProgress });
    expect(embedRes.output.vectors).toHaveLength(1);
    const rerankRes = await router.run('rerank', { query: 'q', documents: [{ id: 'd1', text: 'doc' }] }, { onProgress });
    expect(rerankRes.output.results).toHaveLength(1);
    const transcribeRes = await router.run('transcribe', { audio_path: '/tmp/a.wav' }, { onProgress });
    expect(transcribeRes.output.text).toBe('ok-transcribe');
    const seeRes = await router.run('see', { image_bytes: new Uint8Array([1]), mime_type: 'image/png', prompt: 'read' }, { onProgress });
    expect(seeRes.output.text).toBe('ok-see');
    expect(progressTicks).toBe(4);
  });

  test('abort signal reaches the provider and rejects with cancelled (streamed and non-streamed)', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    for (const job of ['answer', 'transcribe'] as const) {
      let providerSawAbort = false;
      const router = createModelRouter({
        registry,
        providers: [
          fakeProvider('tinfoil', 'sealed_hardware', {
            run: (_j, _spec, _input, opts) => new Promise((_res, rej) => {
              opts?.signal?.addEventListener('abort', () => {
                providerSawAbort = true;
                rej(new Error('aborted'));
              }, { once: true });
            }),
          }),
        ],
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(new Error('interactive preemption')), 20);
      let caught: unknown;
      try {
        if (job === 'answer') {
          await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] }, { signal: ac.signal });
        } else {
          await router.run('transcribe', { audio_path: '/tmp/a.wav' }, { signal: ac.signal });
        }
      } catch (err) {
        caught = err;
      }
      expect(providerSawAbort).toBe(true);
      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) expect(caught.kind).toBe('cancelled');
    }
  });

  test('stops at daily spending cap with cap_reached and never drops to another model', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger } = makeInMemorySpendLedger(DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD);
    let called = false;
    const router = createModelRouter({
      registry,
      spending: ledger,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', { run: async (j, s) => { called = true; return { job: j, output: { text: '', citations: [] } as never, model_short_name: s.short_name, provider: 'tinfoil', latency_ms: 1, spend: { bucket: 'providers', cost_microusd: 1 } }; } }),
        fakeProvider('venice', 'provider_promise', { run: async (j, s) => { called = true; return { job: j, output: { text: '', citations: [] } as never, model_short_name: s.short_name, provider: 'venice', latency_ms: 1, spend: { bucket: 'providers', cost_microusd: 1 } }; } }),
      ],
    });
    let caught: unknown;
    try {
      await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] });
    } catch (err) {
      caught = err;
    }
    expect(called).toBe(false);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) {
      expect(caught.kind).toBe('cap_reached');
      expect(caught.retryable).toBe(false);
    }
  });
});
