// Milestone 1 SortStage contract tests (Plan 7, R24a, P12, P19a, L0 Amendment 2).
// Covers all non-windowed conformance cases plus M1 single-call sizing, prompt versioning,
// per-item isolation, and strict parsing.

import { describe, expect, test } from '../../../../testkit.ts';
import { runSortStageConformance } from '../../../memory-core/conformance/sort-stage.ts';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  ModelCallError,
  isModelCallError,
  type ModelCallOptions,
  type ModelJob,
  type ModelJobInputMap,
  type ModelJobOutputMap,
  type ModelRouter,
  type ModelRunResult,
  type ModelSpec,
  type SortJobInput,
  type SortJobOutput,
  type SortStageItem,
} from '../../../memory-core/src/index.ts';
import {
  buildSortPolicyPrompt,
  computeJudgeVersion,
  createSortStage,
} from '../../src/privacy/index.ts';

runSortStageConformance(createSortStage, { overlong: 'pending' }, 'L13 SortStage');

function makeSpec(overrides: Partial<ModelSpec> = {}): ModelSpec {
  return {
    short_name: 'synthetic-sort-model',
    provider: 'synthetic-provider',
    provider_model_id: 'synthetic-sort-v1',
    trust_kind: 'local',
    trust_label: 'on this computer',
    context_window: 2 * DEFAULT_LIMITS.ANSWER_CONTEXT_RESERVE_TOKENS,
    capabilities: { structured_output: true },
    ...overrides,
  };
}

function makeRouter(
  handler: (
    input: SortJobInput,
    options?: ModelCallOptions,
  ) => SortJobOutput | Promise<SortJobOutput>,
  spec: ModelSpec = makeSpec(),
) {
  const calls: SortJobInput[] = [];
  const router: ModelRouter = {
    async run<J extends ModelJob>(
      job: J,
      input: ModelJobInputMap[J],
      options?: ModelCallOptions,
    ): Promise<ModelRunResult<J>> {
      expect<ModelJob>(job).toBe('sort');
      const req = input as SortJobInput;
      calls.push(req);
      const output = await handler(req, options);
      return {
        job,
        output: output as ModelJobOutputMap[J],
        model_short_name: spec.short_name,
        provider: spec.provider,
        latency_ms: 1,
        spend: { bucket: spec.provider, cost_microusd: 0 },
      };
    },
    getActiveModel: (job) => (job === 'sort' ? spec : null),
    listJobAssignments: () => [{ job: 'sort', chain: [spec], active: spec, reason: 'test' }],
  };
  return { router, calls, spec };
}

describe('SortStage (Milestone 1)', () => {
  test('empty batch makes zero model calls and returns empty verdicts/undecided', async () => {
    const { router, calls } = makeRouter(() => ({ verdicts: [] }));
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => 'Keep medical notes Secure.',
    });
    expect(await stage.sort([])).toEqual({ verdicts: [], undecided: [] });
    expect(calls).toHaveLength(0);
  });

  test('isolates one item per call and preserves valid verdicts beside malformed or missing items', async () => {
    const { router, calls, spec } = makeRouter((input) => {
      expect(input.items).toHaveLength(1);
      const w = input.items[0]!;
      if (w.item_id === 'item-priv') {
        return {
          verdicts: [
            { item_id: w.item_id, window_index: 0, level: LEVEL_PRIVATE, reason: 'notice' },
          ],
        };
      }
      if (w.item_id === 'item-sec') {
        return {
          verdicts: [
            { item_id: w.item_id, window_index: 0, level: LEVEL_SECURE, reason: 'lab result' },
          ],
        };
      }
      if (w.item_id === 'item-dup') {
        return {
          verdicts: [
            { item_id: w.item_id, window_index: 0, level: LEVEL_PRIVATE, reason: 'first' },
            { item_id: w.item_id, window_index: 0, level: LEVEL_SECURE, reason: 'second' },
          ],
        };
      }
      if (w.item_id === 'item-bad-win') {
        return {
          verdicts: [
            { item_id: w.item_id, window_index: 1, level: LEVEL_PRIVATE, reason: 'wrong' },
          ],
        };
      }
      if (w.item_id === 'item-bad-out') {
        throw new ModelCallError('malformed JSON', {
          kind: 'bad_output',
          provider: spec.provider,
          model_short_name: spec.short_name,
          retryable: false,
        });
      }
      return { verdicts: [] };
    });

    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => 'Keep health and banking records Secure.',
    });
    const batch: SortStageItem[] = [
      { item_id: 'item-priv', body_hash: 'h-priv', title: 'Hours', body_text: 'Open Saturday.' },
      { item_id: 'item-sec', body_hash: 'h-sec', title: 'Labs', body_text: 'Cholesterol panel.' },
      { item_id: 'item-dup', body_hash: 'h-dup', title: 'Dup', body_text: 'Duplicate reply.' },
      { item_id: 'item-bad-win', body_hash: 'h-win', title: 'Win', body_text: 'Wrong window.' },
      { item_id: 'item-bad-out', body_hash: 'h-bad', title: 'Bad', body_text: 'Unparseable.' },
      { item_id: 'item-miss', body_hash: 'h-miss', title: 'Miss', body_text: 'Omitted.' },
    ];

    const res = await stage.sort(batch);
    expect(calls).toHaveLength(batch.length);
    expect(res.verdicts.map((v) => [v.item_id, v.judged_hash, v.level, v.model])).toEqual([
      ['item-priv', 'h-priv', LEVEL_PRIVATE, spec.short_name],
      ['item-sec', 'h-sec', LEVEL_SECURE, spec.short_name],
    ]);
    expect(res.undecided).toEqual([
      { item_id: 'item-dup', judged_hash: 'h-dup', kind: 'bad_output' },
      { item_id: 'item-bad-win', judged_hash: 'h-win', kind: 'bad_output' },
      { item_id: 'item-bad-out', judged_hash: 'h-bad', kind: 'bad_output' },
      { item_id: 'item-miss', judged_hash: 'h-miss', kind: 'missing' },
    ]);
  });

  test('respects quirks.max_input_chars by leaving overlong items pending with zero calls', async () => {
    const cap =
      buildSortPolicyPrompt('Keep receipts Secure.').length + DEFAULT_LIMITS.SNIPPET_MAX_CHARS;
    const { router, calls } = makeRouter(
      (input) => ({
        verdicts: input.items.map((w) => ({
          item_id: w.item_id,
          window_index: w.window_index,
          level: LEVEL_PRIVATE,
          reason: 'ok',
        })),
      }),
      makeSpec({ quirks: { max_input_chars: cap } }),
    );

    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => 'Keep receipts Secure.',
    });
    const res = await stage.sort([
      { item_id: 'long-1', body_hash: 'h-long', title: 'Long', body_text: 'a'.repeat(cap + 1) },
    ]);
    expect(calls).toEqual([]);
    expect(res.verdicts).toEqual([]);
    expect(res.undecided).toEqual([{ item_id: 'long-1', judged_hash: 'h-long', kind: 'missing' }]);
  });

  test('aborted signal rejects with ModelCallError(kind: cancelled) without calling the model', async () => {
    const { router, calls } = makeRouter(() => ({ verdicts: [] }));
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => 'Keep finance Secure.',
    });
    const ac = new AbortController();
    ac.abort(new Error('interactive preemption'));
    const err = await stage
      .sort([{ item_id: 'c1', body_hash: 'h-c1', title: 'Note', body_text: 'Hello.' }], {
        signal: ac.signal,
      })
      .catch((e: unknown) => e);
    expect(calls).toHaveLength(0);
    expect(isModelCallError(err) && err.kind).toBe('cancelled');
  });

  test('retryable unavailable errors propagate as ModelCallError', async () => {
    const spec = makeSpec();
    const { router } = makeRouter(() => {
      throw new ModelCallError('provider unreachable', {
        kind: 'unavailable',
        provider: spec.provider,
        model_short_name: spec.short_name,
        retryable: true,
      });
    }, spec);
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => 'Keep finance Secure.',
    });
    const err = await stage
      .sort([{ item_id: 'u1', body_hash: 'h-u1', title: 'Note', body_text: 'Hello.' }])
      .catch((e: unknown) => e);
    expect(isModelCallError(err) && err.kind).toBe('unavailable');
  });

  test('judge_version changes when policy or model changes and policy_prompt override is honored', async () => {
    const { router, calls } = makeRouter((input) => ({
      verdicts: input.items.map((w) => ({
        item_id: w.item_id,
        window_index: w.window_index,
        level: LEVEL_PRIVATE,
        reason: 'ok',
      })),
    }));
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => 'Default policy.',
    });
    const resA = await stage.sort(
      [{ item_id: 'v1', body_hash: 'h-v1', title: 'A', body_text: 'Note A.' }],
      { policy_prompt: 'Policy A.' },
    );
    const resB = await stage.sort(
      [{ item_id: 'v2', body_hash: 'h-v2', title: 'B', body_text: 'Note B.' }],
      { policy_prompt: 'Policy B.' },
    );
    expect(calls[0]?.policy_prompt).toContain('Policy A.');
    expect(calls[1]?.policy_prompt).toContain('Policy B.');
    expect(resA.verdicts[0]?.judge_version).not.toBe(resB.verdicts[0]?.judge_version);
    expect(computeJudgeVersion('same', 'model-a')).not.toBe(computeJudgeVersion('same', 'model-b'));
  });
});
