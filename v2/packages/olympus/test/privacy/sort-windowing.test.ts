// Verifies SortStage splits overlong documents into overlapping windows inside the conservative
// context budget, short-circuits on the first Secure window, and leaves partial failures undecided.

import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  ModelCallError,
  type ModelRouter,
  type ModelSpec,
  type SortJobInput,
  type SortJobOutput,
} from '@olympus/memory-core';
import { describe, expect, test } from '../../../../testkit.ts';
import { createSortStage } from '../../src/privacy/sort.ts';

function makeSpec(overrides: Partial<ModelSpec> = {}): ModelSpec {
  return {
    short_name: 'test-sort-model',
    provider: 'server',
    provider_model_id: 'delphi/default-chat',
    trust_kind: 'provider_promise',
    trust_label: "the provider's promise",
    context_window: 4_500,
    capabilities: { structured_output: true },
    ...overrides,
  };
}

function makeRouter(
  spec: ModelSpec,
  handler: (input: SortJobInput) => SortJobOutput,
): { router: ModelRouter; calls: SortJobInput[] } {
  const calls: SortJobInput[] = [];
  const router = {
    getActiveModel: () => spec,
    run: async (_job: string, input: SortJobInput) => {
      calls.push(input);
      return {
        output: handler(input),
        model_short_name: spec.short_name,
        provider: spec.provider,
        usage: { input_tokens: 100, output_tokens: 20 },
      };
    },
  } as unknown as ModelRouter;
  return { router, calls };
}

describe('createSortStage windowing', () => {
  test('short item uses a single window with window_index 0', async () => {
    const spec = makeSpec({ context_window: 32_768 });
    const { router, calls } = makeRouter(spec, (input) => ({
      verdicts: [
        {
          item_id: input.items[0]!.item_id,
          window_index: input.items[0]!.window_index,
          level: LEVEL_PRIVATE,
          reason: 'work',
        },
      ],
    }));
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => 'Health and finance are secure.',
    });

    const res = await stage.sort([
      {
        item_id: 'item-short',
        body_hash: 'h1',
        title: 'Meeting notes',
        body_text: 'Quick sync on roadmap milestones.',
      },
    ]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.items[0]!.window_index).toBe(0);
    expect(res.undecided).toHaveLength(0);
    expect(res.verdicts).toHaveLength(1);
    expect(res.verdicts[0]!.level).toBe(LEVEL_PRIVATE);
    expect(res.verdicts[0]!.windows_evaluated).toBe(1);
  });

  test('long document splits into overlapping windows that each fit within the conservative context budget', async () => {
    // context_window=4500 minus ANSWER_CONTEXT_RESERVE_TOKENS(1024)=3476 tokens -> 4171 total chars.
    // JUDGE_BASE_PROMPT is ~3300 chars, leaving ~850 chars per window for serialized JSON.
    const spec = makeSpec({ context_window: 4_500 });
    const { router, calls } = makeRouter(spec, (input) => ({
      verdicts: [
        {
          item_id: input.items[0]!.item_id,
          window_index: input.items[0]!.window_index,
          level: LEVEL_PRIVATE,
          reason: 'reference',
        },
      ],
    }));
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => '',
    });

    const body = Array.from({ length: 120 }, (_, i) => `chunk-${String(i).padStart(3, '0')} `).join(
      '',
    );
    const res = await stage.sort([
      {
        item_id: 'item-long',
        body_hash: 'h-long',
        title: 'Big Dropbox doc',
        body_text: body,
      },
    ]);

    expect(calls.length).toBeGreaterThan(2);
    const maxBudget = Math.floor((4_500 - DEFAULT_LIMITS.ANSWER_CONTEXT_RESERVE_TOKENS) * 1.2);
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i]!;
      expect(call.items).toHaveLength(1);
      expect(call.items[0]!.window_index).toBe(i);
      const serialized = JSON.stringify([{ i: 1, ...call.items[0]! }]);
      expect(call.policy_prompt.length + serialized.length).toBeLessThanOrEqual(maxBudget);
    }
    // Consecutive windows overlap on the exact tail/head overlap span.
    const w0 = calls[0]!.items[0]!.text;
    const w1 = calls[1]!.items[0]!.text;
    const expectedOverlap = Math.min(
      DEFAULT_LIMITS.JUDGE_WINDOW_OVERLAP_CHARS,
      Math.floor(w0.length / 4),
    );
    expect(expectedOverlap).toBeGreaterThan(0);
    expect(w1.startsWith(w0.slice(-expectedOverlap))).toBe(true);
    // Final window reaches the end of the document.
    expect(calls[calls.length - 1]!.items[0]!.text.endsWith(body.slice(-30))).toBe(true);

    expect(res.undecided).toHaveLength(0);
    expect(res.verdicts).toHaveLength(1);
    expect(res.verdicts[0]!.level).toBe(LEVEL_PRIVATE);
    expect(res.verdicts[0]!.windows_evaluated).toBe(calls.length);
  });

  test('escape-heavy JSON content shrinks windows so serialized payload never exceeds budget', async () => {
    const spec = makeSpec({ context_window: 4_500 });
    const { router, calls } = makeRouter(spec, (input) => ({
      verdicts: [
        {
          item_id: input.items[0]!.item_id,
          window_index: input.items[0]!.window_index,
          level: LEVEL_PRIVATE,
          reason: 'log',
        },
      ],
    }));
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => '',
    });

    // Quotes and newlines double in length under JSON.stringify.
    const escapeHeavy = '"line"\n'.repeat(300);
    const res = await stage.sort([
      {
        item_id: 'item-escaped',
        body_hash: 'h-esc',
        title: 'Escaped log',
        body_text: escapeHeavy,
      },
    ]);

    const maxBudget = Math.floor((4_500 - DEFAULT_LIMITS.ANSWER_CONTEXT_RESERVE_TOKENS) * 1.2);
    expect(calls.length).toBeGreaterThan(3);
    for (const call of calls) {
      const serialized = JSON.stringify([{ i: 1, ...call.items[0]! }]);
      expect(call.policy_prompt.length + serialized.length).toBeLessThanOrEqual(maxBudget);
    }
    expect(res.verdicts).toHaveLength(1);
    expect(res.verdicts[0]!.windows_evaluated).toBe(calls.length);
  });

  test('short-circuits on the first Secure window without evaluating remaining windows', async () => {
    const spec = makeSpec({ context_window: 4_500 });
    const { router, calls } = makeRouter(spec, (input) => {
      const win = input.items[0]!;
      const isSecure = win.text.includes('SECRET_LAB_RESULT');
      return {
        verdicts: [
          {
            item_id: win.item_id,
            window_index: win.window_index,
            level: isSecure ? LEVEL_SECURE : LEVEL_PRIVATE,
            reason: isSecure ? 'health' : 'general',
          },
        ],
      };
    });
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => '',
    });

    const body = `${'a'.repeat(1_100)} SECRET_LAB_RESULT ${'b'.repeat(3_000)}`;
    const res = await stage.sort([
      {
        item_id: 'item-secure-mid',
        body_hash: 'h-sec',
        title: 'Long archive',
        body_text: body,
      },
    ]);

    expect(res.undecided).toHaveLength(0);
    expect(res.verdicts).toHaveLength(1);
    expect(res.verdicts[0]!.level).toBe(LEVEL_SECURE);
    expect(res.verdicts[0]!.windows_evaluated).toBe(calls.length);
    // Stopped before scanning the trailing 2000 chars of 'b'.
    expect(calls.length).toBeLessThan(5);
  });

  test('marks item undecided if any window returns missing or bad_output', async () => {
    const spec = makeSpec({ context_window: 4_500 });
    const { router, calls } = makeRouter(spec, (input) => {
      const win = input.items[0]!;
      if (win.window_index === 1) {
        return { verdicts: [] };
      }
      return {
        verdicts: [
          {
            item_id: win.item_id,
            window_index: win.window_index,
            level: LEVEL_PRIVATE,
            reason: 'general',
          },
        ],
      };
    });
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => '',
    });

    const res = await stage.sort([
      {
        item_id: 'item-bad-win',
        body_hash: 'h-bad',
        title: 'Doc',
        body_text: 'z'.repeat(3_000),
      },
    ]);

    expect(calls).toHaveLength(2);
    expect(res.verdicts).toHaveLength(0);
    expect(res.undecided).toEqual([
      { item_id: 'item-bad-win', judged_hash: 'h-bad', kind: 'missing' },
    ]);
  });

  test('batches short single-window items into one call and isolates missing/failed entries via fallback', async () => {
    const spec = makeSpec({ context_window: 131_072 });
    const { router, calls } = makeRouter(spec, (input) => {
      if (input.items.length > 1) {
        // Omit item-2 in the batch response to verify single-item fallback isolation.
        return {
          verdicts: input.items
            .filter((it) => it.item_id !== 'item-2')
            .map((it) => ({
              item_id: it.item_id,
              window_index: 0,
              level: it.text.includes('TAX_RETURN') ? LEVEL_SECURE : LEVEL_PRIVATE,
              reason: it.text.includes('TAX_RETURN') ? 'financial' : 'ordinary',
            })),
        };
      }
      const only = input.items[0]!;
      return {
        verdicts: [
          {
            item_id: only.item_id,
            window_index: 0,
            level: LEVEL_SECURE,
            reason: 'health',
          },
        ],
      };
    });
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => 'Health and finance are secure.',
    });

    const res = await stage.sort([
      { item_id: 'item-1', body_hash: 'h1', title: null, body_text: 'See you at 3pm' },
      { item_id: 'item-2', body_hash: 'h2', title: null, body_text: 'Lab result LDL 145' },
      { item_id: 'item-3', body_hash: 'h3', title: null, body_text: '2025 TAX_RETURN attached' },
    ]);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.items).toHaveLength(3);
    expect(calls[1]!.items).toHaveLength(1);
    expect(calls[1]!.items[0]!.item_id).toBe('item-2');
    expect(res.undecided).toHaveLength(0);
    expect(res.verdicts).toHaveLength(3);
    const byId = new Map(res.verdicts.map((v) => [v.item_id, v]));
    expect(byId.get('item-1')!.level).toBe(LEVEL_PRIVATE);
    expect(byId.get('item-2')!.level).toBe(LEVEL_SECURE);
    expect(byId.get('item-3')!.level).toBe(LEVEL_SECURE);
  });

  test('falls back to individual judging when a batched call fails with provider_error', async () => {
    const spec = makeSpec({ context_window: 131_072 });
    const { router, calls } = makeRouter(spec, (input) => {
      if (input.items.length > 1) {
        throw new ModelCallError('batch failed', {
          kind: 'provider_error',
          provider: 'server',
          model_short_name: spec.short_name,
          retryable: true,
        });
      }
      const only = input.items[0]!;
      return {
        verdicts: [
          { item_id: only.item_id, window_index: 0, level: LEVEL_PRIVATE, reason: 'ordinary' },
        ],
      };
    });
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => '',
    });

    const res = await stage.sort([
      { item_id: 'b1', body_hash: 'hb1', title: null, body_text: 'hello' },
      { item_id: 'b2', body_hash: 'hb2', title: null, body_text: 'world' },
    ]);

    expect(calls).toHaveLength(3);
    expect(res.undecided).toHaveLength(0);
    expect(res.verdicts).toHaveLength(2);
  });

  test('caps single-window size at 48,000 chars on 131k-context servers so dense docs split safely', async () => {
    const spec = makeSpec({ context_window: 131_072 });
    const { router, calls } = makeRouter(spec, (input) => ({
      verdicts: [
        {
          item_id: input.items[0]!.item_id,
          window_index: input.items[0]!.window_index,
          level: LEVEL_PRIVATE,
          reason: 'reference',
        },
      ],
    }));
    const stage = createSortStage({
      models: router,
      limits: DEFAULT_LIMITS,
      getPolicyPrompt: () => '',
    });

    const res = await stage.sort([
      {
        item_id: 'dense-json',
        body_hash: 'hd',
        title: 'materialize-plan.json',
        body_text: 'a'.repeat(110_000),
      },
    ]);

    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const call of calls) {
      expect(call.items).toHaveLength(1);
      expect(JSON.stringify([{ i: 1, ...call.items[0]! }]).length).toBeLessThanOrEqual(48_000);
    }
    expect(res.verdicts).toHaveLength(1);
  });
});
