// SortStage contract conformance suite (Plan 3.2, 4.2, R24, P12, P19a, L0 Amendment 2).
// Runs through v2/testkit.ts on both Bun and Node.

import { describe, expect, test } from '../../../testkit.ts';
import {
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
} from '../src/contracts/model-provider.ts';
import type { SortStage, SortStageDeps, SortStageItem } from '../src/contracts/sort-stage.ts';
import { DEFAULT_LIMITS } from '../src/limits.ts';
import { LEVEL_PRIVATE, LEVEL_SECURE } from '../src/types.ts';

export type SortStageFactory = (deps: SortStageDeps) => SortStage | Promise<SortStage>;

function makeSyntheticSortSpec(contextWindow = 4096): ModelSpec {
  return {
    short_name: 'synthetic-sort-model',
    provider: 'synthetic-provider',
    provider_model_id: 'synthetic-sort-v1',
    trust_kind: 'local',
    trust_label: 'on this computer',
    context_window: contextWindow,
    capabilities: { structured_output: true },
  };
}

function createScriptedSortRouter(
  handler: (
    input: SortJobInput,
    options?: ModelCallOptions,
  ) => SortJobOutput | Promise<SortJobOutput>,
  spec: ModelSpec = makeSyntheticSortSpec(),
): { readonly router: ModelRouter; readonly calls: SortJobInput[] } {
  const calls: SortJobInput[] = [];
  const router: ModelRouter = {
    async run<J extends ModelJob>(
      job: J,
      input: ModelJobInputMap[J],
      options?: ModelCallOptions,
    ): Promise<ModelRunResult<J>> {
      if (job !== 'sort') {
        throw new Error(`Unexpected model job in SortStage conformance: ${job}`);
      }
      const sortInput = input as SortJobInput;
      calls.push(sortInput);
      const output = await handler(sortInput, options);
      return {
        job,
        output: output as ModelJobOutputMap[J],
        model_short_name: spec.short_name,
        provider: spec.provider,
        latency_ms: 1,
        spend: { bucket: spec.provider, cost_microusd: 0 },
      };
    },
    getActiveModel(job: ModelJob): ModelSpec | null {
      return job === 'sort' ? spec : null;
    },
    listJobAssignments() {
      return [{ job: 'sort', chain: [spec], active: spec, reason: 'conformance' }];
    },
  };
  return { router, calls };
}

/**
 * Which of two written behaviours for an item longer than the model's input the stage claims
 * (Amendment 46 part 6a).
 * `pending` (Milestone 1): the item stays pending, with no model call and no verdict.
 * `windowed` (Milestone 2): the item is judged in windows.
 * `pending` is removed when Milestone 2's sort stage lands.
 */
export interface SortStageConformanceOptions {
  readonly overlong: 'pending' | 'windowed';
}

export function runSortStageConformance(
  makeSortStage: SortStageFactory,
  options: SortStageConformanceOptions,
  label = 'SortStage',
): void {
  describe(`${label} conformance`, () => {
    test('A2: sorts short items with no scope or store and echoes item_id, judged_hash, model, and judge_version', async () => {
      const { router, calls } = createScriptedSortRouter((input) => ({
        verdicts: input.items.map((w) => ({
          item_id: w.item_id,
          window_index: w.window_index,
          level: w.text.includes('MEDICAL_DIAGNOSIS') ? LEVEL_SECURE : LEVEL_PRIVATE,
          reason: w.text.includes('MEDICAL_DIAGNOSIS') ? 'medical record' : 'public announcement',
        })),
      }));

      const stage = await makeSortStage({
        models: router,
        limits: DEFAULT_LIMITS,
        getPolicyPrompt: () => 'Keep medical and finance records Secure.',
      });

      expect(await stage.sort([])).toEqual({ verdicts: [], undecided: [] });
      expect(calls).toHaveLength(0);

      const items: SortStageItem[] = [
        {
          item_id: 'item-priv',
          body_hash: 'hash-priv-1',
          title: 'Newsletter',
          body_text: 'Weekly community garden schedule for May.',
        },
        {
          item_id: 'item-sec',
          body_hash: 'hash-sec-1',
          title: 'Lab summary',
          body_text: 'MEDICAL_DIAGNOSIS follow-up blood panel.',
        },
      ];

      const res = await stage.sort(items);
      expect(res.undecided).toHaveLength(0);
      expect(res.verdicts).toHaveLength(2);
      const vPriv = res.verdicts.find((v) => v.item_id === 'item-priv');
      const vSec = res.verdicts.find((v) => v.item_id === 'item-sec');

      expect(vPriv?.judged_hash).toBe('hash-priv-1');
      expect(vPriv?.level).toBe(LEVEL_PRIVATE);
      expect((vPriv?.model ?? '').length).toBeGreaterThan(0);
      expect((vPriv?.judge_version ?? '').length).toBeGreaterThan(0);

      expect(vSec?.judged_hash).toBe('hash-sec-1');
      expect(vSec?.level).toBe(LEVEL_SECURE);
      expect((vSec?.model ?? '').length).toBeGreaterThan(0);
      expect((vSec?.judge_version ?? '').length).toBeGreaterThan(0);
    });

    test('P19a/A2-fix: malformed or missing output yields undecided (no verdict) while the rest of the batch keeps theirs', async () => {
      const goodItem: SortStageItem = {
        item_id: 'item-good',
        body_hash: 'hash-good',
        title: 'Garden schedule',
        body_text: 'Public community garden schedule.',
      };
      const badLevelItem: SortStageItem = {
        item_id: 'item-bad-level',
        body_hash: 'hash-bad-level',
        title: 'Corrupted verdict note',
        body_text: 'Ordinary note whose model verdict has an invalid level.',
      };
      const missingItem: SortStageItem = {
        item_id: 'item-missing',
        body_hash: 'hash-missing',
        title: 'Omitted note',
        body_text: 'Ordinary note omitted by the model.',
      };

      // Case 1: mixed batch — one valid verdict, one invalid numeric level, one omitted item.
      const mixedRouter = createScriptedSortRouter((input) => ({
        verdicts: input.items.flatMap((w) => {
          if (w.item_id === 'item-good') {
            return [
              {
                item_id: w.item_id,
                window_index: w.window_index,
                level: LEVEL_PRIVATE,
                reason: 'public',
              },
            ];
          }
          if (w.item_id === 'item-bad-level') {
            return [
              {
                item_id: w.item_id,
                window_index: w.window_index,
                level: 99 as never,
                reason: 'corrupted',
              },
            ];
          }
          return [];
        }),
      }));
      const stageMixed = await makeSortStage({
        models: mixedRouter.router,
        limits: DEFAULT_LIMITS,
        getPolicyPrompt: () => 'Keep sensitive notes Secure.',
      });
      const mixedRes = await stageMixed.sort([goodItem, badLevelItem, missingItem]);
      expect(mixedRes.verdicts).toHaveLength(1);
      expect(mixedRes.verdicts[0]?.item_id).toBe('item-good');
      expect(mixedRes.verdicts[0]?.judged_hash).toBe('hash-good');
      expect(mixedRes.verdicts[0]?.level).toBe(LEVEL_PRIVATE);

      expect(mixedRes.undecided).toHaveLength(2);
      const uBad = mixedRes.undecided.find((u) => u.item_id === 'item-bad-level');
      const uMissing = mixedRes.undecided.find((u) => u.item_id === 'item-missing');
      expect(uBad).toEqual({
        item_id: 'item-bad-level',
        judged_hash: 'hash-bad-level',
        kind: 'bad_output',
      });
      expect(uMissing).toEqual({
        item_id: 'item-missing',
        judged_hash: 'hash-missing',
        kind: 'missing',
      });

      // Case 2: model rejects with ModelCallError(kind: 'bad_output') -> undecided, no verdict.
      const badOutRouter = createScriptedSortRouter(() => {
        throw new ModelCallError('unparseable verdict JSON', {
          kind: 'bad_output',
          provider: 'synthetic-provider',
          model_short_name: 'synthetic-sort-model',
          retryable: false,
        });
      });
      const stageBadOut = await makeSortStage({
        models: badOutRouter.router,
        limits: DEFAULT_LIMITS,
        getPolicyPrompt: () => 'Keep sensitive notes Secure.',
      });
      const resBadOut = await stageBadOut.sort([badLevelItem]);
      expect(resBadOut.verdicts).toHaveLength(0);
      expect(resBadOut.undecided).toEqual([
        { item_id: 'item-bad-level', judged_hash: 'hash-bad-level', kind: 'bad_output' },
      ]);
    });

    if (options.overlong === 'pending') {
      test('A46: an item longer than the model input stays pending with no model call', async () => {
        const body_text = 'Public annual report filler paragraph with benign facts. '.repeat(120);
        const { router, calls } = createScriptedSortRouter(
          (input) => ({
            verdicts: input.items.map((w) => ({
              item_id: w.item_id,
              window_index: w.window_index,
              level: LEVEL_PRIVATE,
              reason: 'benign',
            })),
          }),
          makeSyntheticSortSpec(512),
        );
        const stage = await makeSortStage({
          models: router,
          limits: DEFAULT_LIMITS,
          getPolicyPrompt: () => 'Keep financial accounts Secure.',
        });
        const res = await stage.sort([
          { item_id: 'item-overlong', body_hash: 'hash-overlong', title: 'Long report', body_text },
        ]);
        expect(calls).toHaveLength(0);
        expect(res.verdicts).toHaveLength(0);
        expect(res.undecided).toHaveLength(1);
        expect(res.undecided[0]?.item_id).toBe('item-overlong');
        expect(res.undecided[0]?.judged_hash).toBe('hash-overlong');
      });
    } else {
      test('R24/A2-fix: windowed items settle Secure if any window is Secure, otherwise any unreadable window makes it undecided', async () => {
        const tailMarker = 'SENSITIVE_TAIL_BANK_ACCOUNT_CLAUSE';
        const filler = 'Public annual report filler paragraph with benign facts. '.repeat(120);
        const longSecureBody = `${filler}\n${tailMarker}\n`;
        const longPrivateBody = `${filler}\nBenign closing remarks.\n`;

        const seenTexts: string[] = [];
        const smallWindowSpec = makeSyntheticSortSpec(512);
        const { router } = createScriptedSortRouter(
          (input) => ({
            verdicts: input.items.map((w) => {
              seenTexts.push(w.text);
              return {
                item_id: w.item_id,
                window_index: w.window_index,
                level: w.text.includes(tailMarker) ? LEVEL_SECURE : LEVEL_PRIVATE,
                reason: w.text.includes(tailMarker) ? 'sensitive tail window' : 'benign window',
              };
            }),
          }),
          smallWindowSpec,
        );

        const stage = await makeSortStage({
          models: router,
          limits: DEFAULT_LIMITS,
          getPolicyPrompt: () => 'Keep financial accounts Secure.',
        });

        const secureRes = await stage.sort([
          {
            item_id: 'item-long-sec',
            body_hash: 'hash-long-sec',
            title: 'Long report',
            body_text: longSecureBody,
          },
        ]);
        expect(seenTexts.some((t) => t.includes(tailMarker))).toBe(true);
        expect(seenTexts.length).toBeGreaterThan(1);
        expect(secureRes.undecided).toHaveLength(0);
        expect(secureRes.verdicts).toHaveLength(1);
        expect(secureRes.verdicts[0]?.level).toBe(LEVEL_SECURE);
        expect(secureRes.verdicts[0]?.judged_hash).toBe('hash-long-sec');

        const privateRes = await stage.sort([
          {
            item_id: 'item-long-priv',
            body_hash: 'hash-long-priv',
            title: 'Long public report',
            body_text: longPrivateBody,
          },
        ]);
        expect(privateRes.undecided).toHaveLength(0);
        expect(privateRes.verdicts).toHaveLength(1);
        expect(privateRes.verdicts[0]?.level).toBe(LEVEL_PRIVATE);
        expect(privateRes.verdicts[0]?.judged_hash).toBe('hash-long-priv');

        // Window 0 unreadable (invalid level) + tail window Secure -> any window Secure settles it Secure.
        const mixedWinRouter = createScriptedSortRouter(
          (input) => ({
            verdicts: input.items.map((w) => {
              if (w.text.includes(tailMarker)) {
                return {
                  item_id: w.item_id,
                  window_index: w.window_index,
                  level: LEVEL_SECURE,
                  reason: 'sensitive tail',
                };
              }
              if (w.window_index === 0) {
                return {
                  item_id: w.item_id,
                  window_index: w.window_index,
                  level: 99 as never,
                  reason: 'corrupted w0',
                };
              }
              return {
                item_id: w.item_id,
                window_index: w.window_index,
                level: LEVEL_PRIVATE,
                reason: 'benign',
              };
            }),
          }),
          smallWindowSpec,
        );
        const stageMixedWin = await makeSortStage({
          models: mixedWinRouter.router,
          limits: DEFAULT_LIMITS,
          getPolicyPrompt: () => 'Keep financial accounts Secure.',
        });
        const mixedWinRes = await stageMixedWin.sort([
          {
            item_id: 'item-long-sec-partial-bad',
            body_hash: 'hash-long-sec-partial-bad',
            title: 'Long report with one bad window',
            body_text: longSecureBody,
          },
        ]);
        expect(mixedWinRes.undecided).toHaveLength(0);
        expect(mixedWinRes.verdicts).toHaveLength(1);
        expect(mixedWinRes.verdicts[0]?.level).toBe(LEVEL_SECURE);
        expect(mixedWinRes.verdicts[0]?.judged_hash).toBe('hash-long-sec-partial-bad');

        // No window Secure, one window unreadable (missing) -> undecided, never settled Private.
        const missingWinRouter = createScriptedSortRouter(
          (input) => ({
            verdicts: input.items.flatMap((w) =>
              w.window_index === 0
                ? [
                    {
                      item_id: w.item_id,
                      window_index: w.window_index,
                      level: LEVEL_PRIVATE,
                      reason: 'benign w0',
                    },
                  ]
                : [],
            ),
          }),
          smallWindowSpec,
        );
        const stageMissingWin = await makeSortStage({
          models: missingWinRouter.router,
          limits: DEFAULT_LIMITS,
          getPolicyPrompt: () => 'Keep financial accounts Secure.',
        });
        const missingWinRes = await stageMissingWin.sort([
          {
            item_id: 'item-long-missing-win',
            body_hash: 'hash-long-missing-win',
            title: 'Long report with missing tail verdict',
            body_text: longPrivateBody,
          },
        ]);
        expect(missingWinRes.verdicts).toHaveLength(0);
        expect(missingWinRes.undecided).toEqual([
          {
            item_id: 'item-long-missing-win',
            judged_hash: 'hash-long-missing-win',
            kind: 'missing',
          },
        ]);
      });
    }

    test('P12/M0 test 5: aborted sort rejects with ModelCallError(kind: cancelled) so queue can re-queue', async () => {
      const { router } = createScriptedSortRouter((_input, options) => {
        if (options?.signal?.aborted) {
          throw new ModelCallError('preempted by interactive ask', {
            kind: 'cancelled',
            provider: 'synthetic-provider',
            model_short_name: 'synthetic-sort-model',
            retryable: true,
          });
        }
        return { verdicts: [] };
      });

      const stage = await makeSortStage({
        models: router,
        limits: DEFAULT_LIMITS,
        getPolicyPrompt: () => 'Keep sensitive notes Secure.',
      });

      const ac = new AbortController();
      ac.abort(new Error('interactive preemption'));

      let caught: unknown;
      try {
        await stage.sort(
          [
            {
              item_id: 'item-cancel',
              body_hash: 'hash-cancel',
              title: 'Note',
              body_text: 'Ordinary text.',
            },
          ],
          { signal: ac.signal },
        );
      } catch (err) {
        caught = err;
      }

      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) {
        expect(caught.kind).toBe('cancelled');
      }
    });

    test('R9: retryable provider failures propagate as ModelCallError rather than settling a verdict', async () => {
      const { router } = createScriptedSortRouter(() => {
        throw new ModelCallError('provider unreachable', {
          kind: 'unavailable',
          provider: 'synthetic-provider',
          model_short_name: 'synthetic-sort-model',
          retryable: true,
        });
      });

      const stage = await makeSortStage({
        models: router,
        limits: DEFAULT_LIMITS,
        getPolicyPrompt: () => 'Keep sensitive notes Secure.',
      });

      let caught: unknown;
      try {
        await stage.sort([
          {
            item_id: 'item-down',
            body_hash: 'hash-down',
            title: 'Note',
            body_text: 'Ordinary text.',
          },
        ]);
      } catch (err) {
        caught = err;
      }

      expect(isModelCallError(caught)).toBe(true);
      if (isModelCallError(caught)) {
        expect(caught.kind).toBe('unavailable');
      }
    });
  });
}
