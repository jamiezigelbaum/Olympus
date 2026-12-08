// Router tests: reachability failover, no failover on model errors or embed, stall timers, abort, spend cap.

import { DEFAULT_LIMITS, type Limits, type ModelProvider, type ModelSpec, type Spending } from '@olympus/memory-core';
import { describe, expect, test } from '../../../testkit.ts';
import {
  callError,
  createModelRouter,
  isModelCallError,
  parseModelsYaml,
  TRUST_LABELS,
  type SpendingLedger,
} from '../src/index.ts';

const ROUTER_TEST_YAML = `
models:
  tinfoil-primary:
    provider: tinfoil
    provider_model_id: kimi-k3-1-pro
    trust_kind: sealed_hardware
    trust_label: "${TRUST_LABELS.sealed_hardware}"
    context_window: 131072
    capabilities: { structured_output: true }
  venice-backup:
    provider: venice
    provider_model_id: kimi-k3
    trust_kind: provider_promise
    trust_label: "${TRUST_LABELS.provider_promise}"
    context_window: 131072
    capabilities: { structured_output: true }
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
  rerank: []
  transcribe: []
  see: []
`;

function makeInMemorySpending(initialMicrousd = 0): { ledger: SpendingLedger; entries: Spending[] } {
  const entries: Spending[] = [];
  let total = initialMicrousd;
  const ledger: SpendingLedger = {
    async recordSpending(input) {
      total += input.cost_microusd;
      const row: Spending = {
        id: `sp-${entries.length + 1}`,
        bucket: input.bucket,
        job: input.job ?? null,
        model_short_name: input.model_short_name ?? null,
        day_utc: input.day_utc,
        cost_microusd: input.cost_microusd,
        units: input.units ?? 0,
        created_at: Date.now(),
      };
      entries.push(row);
      return row;
    },
    async getDailySpending(bucket, dayUtc) {
      return { bucket, day_utc: dayUtc, total_microusd: total, total_units: entries.length };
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
    supportedJobs: ['answer', 'sort', 'embed'],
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
  test('moves to next entry only when unreachable, records model_short_name and reason', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger, entries } = makeInMemorySpending();
    const router = createModelRouter({
      registry,
      spending: ledger,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          available: true,
          run: async (_j, spec) => { throw callError('unavailable', 'tinfoil', spec.short_name, true, 'connection refused'); },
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

  test('does NOT move to next entry on model/context-length error or bad_output', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    let backupCalled = false;
    const router = createModelRouter({
      registry,
      providers: [
        fakeProvider('tinfoil', 'sealed_hardware', {
          run: async (_j, spec) => { throw callError('provider_error', 'tinfoil', spec.short_name, false, 'context_length_exceeded'); },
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

  test('stalled stream fires stall timer with reason, while slow producing stream completes', async () => {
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

    // Case 2: slow stream that emits progress every 25ms for 150ms (> 70ms stall window) succeeds.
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

  test('abort signal reaches the provider and rejects with cancelled', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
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
      await router.run('answer', { question: 'Q?', system_prompt: 'S', evidence: [] }, { signal: ac.signal });
    } catch (err) {
      caught = err;
    }
    expect(providerSawAbort).toBe(true);
    expect(isModelCallError(caught)).toBe(true);
    if (isModelCallError(caught)) expect(caught.kind).toBe('cancelled');
  });

  test('stops at daily spending cap with cap_reached and never drops to another model', async () => {
    const registry = parseModelsYaml(ROUTER_TEST_YAML);
    const { ledger } = makeInMemorySpending(DEFAULT_LIMITS.PROVIDER_DAILY_CAP_MICROUSD);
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
