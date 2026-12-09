// Milestone 1 SortStage (Plan 7, R24a, P19a, L0 Amendment 2).
// Pure stage: no ReadScope, no Store handle. Single-call judging only; overlong items stay pending.

import {
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  ModelCallError,
  isModelCallError,
  type CreateSortStage,
  type Limits,
  type ModelSpec,
  type SortItemWindow,
  type SortJobOutput,
  type SortStageUndecided,
  type SortStageVerdict,
  type SortVerdict,
} from '@olympus/memory-core';
import { buildSortPolicyPrompt, computeJudgeVersion } from './prompt.ts';

const CHARS_PER_TOKEN = 4; // number-ok: conservative 4 chars/token estimate for single-call fit check

function maxSingleCallChars(spec: ModelSpec | null, limits: Limits): number | null {
  const caps: number[] = [];
  if (spec?.context_window !== undefined && spec.context_window > 0) {
    const reserve = limits.ANSWER_CONTEXT_RESERVE_TOKENS;
    const tokens =
      spec.context_window > reserve
        ? spec.context_window - reserve
        : Math.floor(spec.context_window / 2);
    caps.push(Math.max(1, tokens) * CHARS_PER_TOKEN);
  }
  const quirkCap = spec?.quirks?.max_input_chars;
  if (typeof quirkCap === 'number' && Number.isInteger(quirkCap) && quirkCap > 0) {
    caps.push(quirkCap);
  }
  return caps.length > 0 ? Math.min(...caps) : null;
}

function parseSingleVerdict(
  output: SortJobOutput | undefined,
  itemId: string,
): SortVerdict | 'missing' | 'bad_output' {
  if (!output || !Array.isArray(output.verdicts)) return 'bad_output';
  let found: SortVerdict | null = null;
  for (const entry of output.verdicts) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'bad_output';
    if (entry.item_id !== itemId) continue;
    if (entry.window_index !== 0 || found !== null) return 'bad_output';
    found = entry;
  }
  if (found === null) return 'missing';
  const validLevel = found.level === LEVEL_PRIVATE || found.level === LEVEL_SECURE;
  return validLevel && typeof found.reason === 'string' ? found : 'bad_output';
}

function cancelled(spec: ModelSpec | null): ModelCallError {
  return new ModelCallError('Sort cancelled', {
    kind: 'cancelled',
    provider: spec?.provider ?? 'unknown',
    model_short_name: spec?.short_name ?? 'unknown',
    retryable: true,
  });
}

export const createSortStage: CreateSortStage = (deps) => ({
  async sort(items, options) {
    if (items.length === 0) return { verdicts: [], undecided: [] };

    const spec = deps.models.getActiveModel('sort');
    if (options?.signal?.aborted) throw cancelled(spec);

    const rawPolicy = options?.policy_prompt ?? (await deps.getPolicyPrompt());
    const policyPrompt = buildSortPolicyPrompt(rawPolicy);
    const maxChars = maxSingleCallChars(spec, deps.limits);

    const verdicts: SortStageVerdict[] = [];
    const undecided: SortStageUndecided[] = [];

    for (const item of items) {
      if (options?.signal?.aborted) throw cancelled(spec);

      const window: SortItemWindow = {
        item_id: item.item_id,
        window_index: 0,
        ...(item.title !== null ? { title: item.title } : {}),
        ...(item.metadata_summary !== undefined ? { metadata_summary: item.metadata_summary } : {}),
        text: item.body_text,
      };
      if (maxChars !== null && policyPrompt.length + JSON.stringify([window]).length > maxChars) {
        undecided.push({ item_id: item.item_id, judged_hash: item.body_hash, kind: 'missing' });
        continue;
      }

      try {
        const res = await deps.models.run(
          'sort',
          { policy_prompt: policyPrompt, items: [window] },
          { ...(options?.signal ? { signal: options.signal } : {}), priority: 'background' },
        );
        const parsed = parseSingleVerdict(res.output, item.item_id);
        if (parsed === 'missing' || parsed === 'bad_output') {
          undecided.push({ item_id: item.item_id, judged_hash: item.body_hash, kind: parsed });
          continue;
        }
        verdicts.push({
          item_id: item.item_id,
          judged_hash: item.body_hash,
          level: parsed.level,
          judge_version: computeJudgeVersion(policyPrompt, res.model_short_name),
          model: res.model_short_name,
          reason: parsed.reason,
          windows_evaluated: 1,
        });
      } catch (err) {
        if (isModelCallError(err) && err.kind === 'bad_output') {
          undecided.push({
            item_id: item.item_id,
            judged_hash: item.body_hash,
            kind: 'bad_output',
          });
          continue;
        }
        throw err;
      }
    }

    return { verdicts, undecided };
  },
});
