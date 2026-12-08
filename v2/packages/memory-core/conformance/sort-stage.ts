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
  handler: (input: SortJobInput, options?: ModelCallOptions) => SortJobOutput | Promise<SortJobOutput>,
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

export function runSortStageConformance(
  makeSortStage: SortStageFactory,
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

      expect(await stage.sort([])).toEqual([]);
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

      const verdicts = await stage.sort(items);
      expect(verdicts).toHaveLength(2);
      const vPriv = verdicts.find((v) => v.item_id === 'item-priv');
      const vSec = verdicts.find((v) => v.item_id === 'item-sec');

      expect(vPriv?.judged_hash).toBe('hash-priv-1');
      expect(vPriv?.level).toBe(LEVEL_PRIVATE);
      expect((vPriv?.model ?? '').length).toBeGreaterThan(0);
      expect((vPriv?.judge_version ?? '').length).toBeGreaterThan(0);

      expect(vSec?.judged_hash).toBe('hash-sec-1');
      expect(vSec?.level).toBe(LEVEL_SECURE);
      expect((vSec?.model ?? '').length).toBeGreaterThan(0);
      expect((vSec?.judge_version ?? '').length).toBeGreaterThan(0);
    });

    test('P19a: missing, malformed, out-of-range, or bad_output responses stay Secure (level 10)', async () => {
      const item: SortStageItem = {
        item_id: 'item-uncertain',
        body_hash: 'hash-uncertain',
        title: 'Ambiguous note',
        body_text: 'Unclear note that must never default to Private.',
      };

      // Case 1: model omits the item from verdicts.
      const missingRouter = createScriptedSortRouter(() => ({ verdicts: [] }));
      const stageMissing = await makeSortStage({
        models: missingRouter.router,
        limits: DEFAULT_LIMITS,
        getPolicyPrompt: () => 'Keep sensitive notes Secure.',
      });
      const resMissing = await stageMissing.sort([item]);
      expect(resMissing).toHaveLength(1);
      expect(resMissing[0]?.item_id).toBe('item-uncertain');
      expect(resMissing[0]?.judged_hash).toBe('hash-uncertain');
      expect(resMissing[0]?.level).toBe(LEVEL_SECURE);

      // Case 2: model rejects with ModelCallError(kind: 'bad_output').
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
      const resBadOut = await stageBadOut.sort([item]);
      expect(resBadOut).toHaveLength(1);
      expect(resBadOut[0]?.level).toBe(LEVEL_SECURE);
      expect(resBadOut[0]?.judged_hash).toBe('hash-uncertain');

      // Case 3: model emits an invalid numeric level.
      const invalidLevelRouter = createScriptedSortRouter((input) => ({
        verdicts: input.items.map((w) => ({
          item_id: w.item_id,
          window_index: w.window_index,
          level: 99 as never,
          reason: 'corrupted level',
        })),
      }));
      const stageInvalid = await makeSortStage({
        models: invalidLevelRouter.router,
        limits: DEFAULT_LIMITS,
        getPolicyPrompt: () => 'Keep sensitive notes Secure.',
      });
      const resInvalid = await stageInvalid.sort([item]);
      expect(resInvalid).toHaveLength(1);
      expect(resInvalid[0]?.level).toBe(LEVEL_SECURE);
    });

    test('R24: long items are windowed across the full body and highest window tier wins', async () => {
      const tailMarker = 'SENSITIVE_TAIL_BANK_ACCOUNT_CLAUSE';
      const filler = 'Public annual report filler paragraph with benign facts. '.repeat(120);
      const longSecureBody = `${filler}\n${tailMarker}\n`;
      const longPrivateBody = `${filler}\nBenign closing remarks.\n`;

      const seenTexts: string[] = [];
      const smallWindowSpec = makeSyntheticSortSpec(512);
      const { router } = createScriptedSortRouter((input) => ({
        verdicts: input.items.map((w) => {
          seenTexts.push(w.text);
          return {
            item_id: w.item_id,
            window_index: w.window_index,
            level: w.text.includes(tailMarker) ? LEVEL_SECURE : LEVEL_PRIVATE,
            reason: w.text.includes(tailMarker) ? 'sensitive tail window' : 'benign window',
          };
        }),
      }), smallWindowSpec);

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
      expect(secureRes).toHaveLength(1);
      expect(secureRes[0]?.level).toBe(LEVEL_SECURE);
      expect(secureRes[0]?.judged_hash).toBe('hash-long-sec');

      const privateRes = await stage.sort([
        {
          item_id: 'item-long-priv',
          body_hash: 'hash-long-priv',
          title: 'Long public report',
          body_text: longPrivateBody,
        },
      ]);
      expect(privateRes).toHaveLength(1);
      expect(privateRes[0]?.level).toBe(LEVEL_PRIVATE);
      expect(privateRes[0]?.judged_hash).toBe('hash-long-priv');
    });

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
