// SortStage (Plan 7, R24a, P19a, L0 Amendment 2).
// Pure stage: no ReadScope, no Store handle. Splits overlong items into overlapping windows
// and short-circuits on the first Secure verdict.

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
  type SortStageItem,
  type SortStageUndecided,
  type SortStageVerdict,
  type SortVerdict,
} from '@olympus/memory-core';
import {
  buildSortBatchPolicyPrompt,
  buildSortPolicyPrompt,
  computeJudgeVersion,
} from './prompt.ts';

// Conservative tokenizer ratio (dense code, JSON, numbers, URLs, and non-Latin text) so
// windowed calls stay inside the model's context window without triggering HTTP 400s.
const CHARS_PER_TOKEN = 1.2; // number-ok: conservative tokenizer headroom for dense documents
// Cap single sort windows well below 131k-token quadratic prefill cliffs so dense JSON/docs
// finish in ~15-45s instead of stalling past MODEL_FIRST_BYTE_STALL_MS on single-slot servers.
const SORT_MAX_WINDOW_CHARS = 48_000; // number-ok: max single-window user payload chars
const SHORT_BATCH_MAX_ITEM_CHARS = 2_000; // number-ok: short single-window item threshold for multi-item batching
const SHORT_BATCH_MAX_PAYLOAD_CHARS = 12_000; // number-ok: conservative serialized payload budget per multi-item sort batch

function maxUserPayloadChars(
  spec: ModelSpec | null,
  limits: Limits,
  policyPromptLength: number,
): number | null {
  const caps: number[] = [];
  if (spec?.context_window && spec.context_window > 0) {
    const reserve = limits.ANSWER_CONTEXT_RESERVE_TOKENS;
    const tokens =
      spec.context_window > reserve
        ? spec.context_window - reserve
        : Math.floor(spec.context_window / 2);
    caps.push(Math.floor(Math.max(1, tokens) * CHARS_PER_TOKEN) - policyPromptLength);
  }
  const quirkCap = spec?.quirks?.max_input_chars;
  if (typeof quirkCap === 'number' && Number.isInteger(quirkCap) && quirkCap > 0) {
    if (policyPromptLength > quirkCap) return 0;
    caps.push(quirkCap);
  }
  return caps.length > 0 ? Math.min(SORT_MAX_WINDOW_CHARS, ...caps) : null;
}

function serializedUserLength(win: SortItemWindow): number {
  return JSON.stringify([{ i: 1, ...win }]).length;
}

function serializedBatchLength(wins: readonly SortItemWindow[]): number {
  return JSON.stringify(wins.map((w, idx) => ({ i: idx + 1, ...w }))).length;
}

function buildItemWindows(
  item: SortStageItem,
  maxUserChars: number | null,
  overlapChars: number,
): readonly SortItemWindow[] {
  const fullWindow: SortItemWindow = {
    item_id: item.item_id,
    window_index: 0,
    ...(item.title !== null ? { title: item.title } : {}),
    ...(item.metadata_summary !== undefined ? { metadata_summary: item.metadata_summary } : {}),
    text: item.body_text,
  };
  if (maxUserChars === null || serializedUserLength(fullWindow) <= maxUserChars) {
    return [fullWindow];
  }
  if (maxUserChars <= 0) return [];

  let title = item.title;
  let metadataSummary = item.metadata_summary;
  const makeWin = (windowIndex: number, text: string): SortItemWindow => ({
    item_id: item.item_id,
    window_index: windowIndex,
    ...(title !== null ? { title } : {}),
    ...(metadataSummary !== undefined ? { metadata_summary: metadataSummary } : {}),
    text,
  });

  // Drop optional metadata/title only if their envelope alone leaves no room for body text.
  if (serializedUserLength(makeWin(0, '')) >= maxUserChars) {
    metadataSummary = undefined;
  }
  if (serializedUserLength(makeWin(0, '')) >= maxUserChars) {
    title = null;
  }

  const windows: SortItemWindow[] = [];
  let offset = 0;
  while (offset < item.body_text.length || windows.length === 0) {
    const windowIndex = windows.length;
    const baseLen = serializedUserLength(makeWin(windowIndex, ''));
    const availChars = maxUserChars - baseLen;
    if (availChars <= 0) return [];

    const remaining = item.body_text.length - offset;
    let sliceLen = Math.min(remaining, availChars);
    let win = makeWin(windowIndex, item.body_text.slice(offset, offset + sliceLen));
    let actualLen = serializedUserLength(win);
    while (actualLen > maxUserChars && sliceLen > 1) {
      const textSerialized = Math.max(1, actualLen - baseLen);
      sliceLen = Math.max(
        1,
        Math.min(sliceLen - 1, Math.floor((sliceLen * availChars) / textSerialized)),
      );
      win = makeWin(windowIndex, item.body_text.slice(offset, offset + sliceLen));
      actualLen = serializedUserLength(win);
    }
    if (actualLen > maxUserChars) return [];

    windows.push(win);
    if (offset + sliceLen >= item.body_text.length) break;

    const overlap = Math.min(overlapChars, Math.floor(sliceLen / 4));
    offset += Math.max(1, sliceLen - overlap);
  }
  return windows;
}

function parseSingleVerdict(
  output: SortJobOutput | undefined,
  itemId: string,
  expectedWindowIndex: number,
): SortVerdict | 'missing' | 'bad_output' {
  if (!output || !Array.isArray(output.verdicts)) return 'bad_output';
  let found: SortVerdict | null = null;
  for (const entry of output.verdicts) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'bad_output';
    if (entry.item_id !== itemId) continue;
    if (entry.window_index !== expectedWindowIndex || found !== null) return 'bad_output';
    found = entry;
  }
  if (found === null) return 'missing';
  const validLevel = found.level === LEVEL_PRIVATE || found.level === LEVEL_SECURE;
  return validLevel && typeof found.reason === 'string' ? found : 'bad_output';
}

function parseBatchVerdicts(
  output: SortJobOutput | undefined,
  expectedItemIds: ReadonlySet<string>,
): ReadonlyMap<string, SortVerdict> {
  const valid = new Map<string, SortVerdict>();
  if (!output || !Array.isArray(output.verdicts)) return valid;
  const seen = new Set<string>();
  const poisoned = new Set<string>();
  for (const entry of output.verdicts) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (!expectedItemIds.has(entry.item_id)) continue;
    if (seen.has(entry.item_id)) {
      poisoned.add(entry.item_id);
      valid.delete(entry.item_id);
      continue;
    }
    seen.add(entry.item_id);
    if (entry.window_index !== 0) continue;
    const validLevel = entry.level === LEVEL_PRIVATE || entry.level === LEVEL_SECURE;
    if (validLevel && typeof entry.reason === 'string' && !poisoned.has(entry.item_id)) {
      valid.set(entry.item_id, entry);
    }
  }
  return valid;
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
    const maxUserChars = maxUserPayloadChars(spec, deps.limits, policyPrompt.length);
    const verdicts: SortStageVerdict[] = [];
    const undecided: SortStageUndecided[] = [];

    const sortSingleItem = async (
      item: SortStageItem,
      windows: readonly SortItemWindow[],
    ): Promise<void> => {
      if (options?.signal?.aborted) throw cancelled(spec);
      if (windows.length === 0) {
        undecided.push({ item_id: item.item_id, judged_hash: item.body_hash, kind: 'missing' });
        return;
      }

      let decidedSecure = false;
      let failed = false;
      let lastVerdict: SortVerdict | null = null;
      let lastModelShortName = '';

      for (let w = 0; w < windows.length; w += 1) {
        if (options?.signal?.aborted) throw cancelled(spec);
        const win = windows[w]!;
        try {
          const res = await deps.models.run(
            'sort',
            { policy_prompt: policyPrompt, items: [win] },
            { ...(options?.signal ? { signal: options.signal } : {}), priority: 'background' },
          );
          const parsed = parseSingleVerdict(res.output, item.item_id, win.window_index);
          if (parsed === 'missing' || parsed === 'bad_output') {
            undecided.push({ item_id: item.item_id, judged_hash: item.body_hash, kind: parsed });
            failed = true;
            break;
          }
          lastVerdict = parsed;
          lastModelShortName = res.model_short_name;
          if (parsed.level === LEVEL_SECURE) {
            verdicts.push({
              item_id: item.item_id,
              judged_hash: item.body_hash,
              level: LEVEL_SECURE,
              judge_version: computeJudgeVersion(policyPrompt, res.model_short_name),
              model: res.model_short_name,
              reason: parsed.reason,
              windows_evaluated: w + 1,
            });
            decidedSecure = true;
            break;
          }
        } catch (err) {
          if (isModelCallError(err) && err.kind === 'bad_output') {
            undecided.push({
              item_id: item.item_id,
              judged_hash: item.body_hash,
              kind: 'bad_output',
            });
            failed = true;
            break;
          }
          throw err;
        }
      }

      if (!failed && !decidedSecure && lastVerdict !== null) {
        verdicts.push({
          item_id: item.item_id,
          judged_hash: item.body_hash,
          level: lastVerdict.level,
          judge_version: computeJudgeVersion(policyPrompt, lastModelShortName),
          model: lastModelShortName,
          reason: lastVerdict.reason,
          windows_evaluated: windows.length,
        });
      }
    };

    const prepared = items.map((item) => ({
      item,
      windows: buildItemWindows(item, maxUserChars, deps.limits.JUDGE_WINDOW_OVERLAP_CHARS),
    }));

    if (prepared.length === 1) {
      await sortSingleItem(prepared[0]!.item, prepared[0]!.windows);
      return { verdicts, undecided };
    }

    const batchPolicyPrompt = buildSortBatchPolicyPrompt(rawPolicy);
    const batchMaxUser = maxUserPayloadChars(spec, deps.limits, batchPolicyPrompt.length);
    const batchPayloadCap =
      batchMaxUser === null
        ? SHORT_BATCH_MAX_PAYLOAD_CHARS
        : Math.min(SHORT_BATCH_MAX_PAYLOAD_CHARS, batchMaxUser);

    const shortCandidates: { readonly item: SortStageItem; readonly window: SortItemWindow }[] = [];
    const individual: {
      readonly item: SortStageItem;
      readonly windows: readonly SortItemWindow[];
    }[] = [];

    for (const entry of prepared) {
      if (
        entry.windows.length === 1 &&
        entry.item.body_text.length <= SHORT_BATCH_MAX_ITEM_CHARS &&
        batchPayloadCap > 0 &&
        serializedUserLength(entry.windows[0]!) <= batchPayloadCap
      ) {
        shortCandidates.push({ item: entry.item, window: entry.windows[0]! });
      } else {
        individual.push(entry);
      }
    }

    // Greedily pack short single-window items into conservative multi-item batches.
    const groups: { readonly item: SortStageItem; readonly window: SortItemWindow }[][] = [];
    let currentGroup: { readonly item: SortStageItem; readonly window: SortItemWindow }[] = [];
    for (const cand of shortCandidates) {
      if (currentGroup.length === 0) {
        currentGroup.push(cand);
        continue;
      }
      const nextWins = [...currentGroup.map((c) => c.window), cand.window];
      if (serializedBatchLength(nextWins) <= batchPayloadCap) {
        currentGroup.push(cand);
      } else {
        groups.push(currentGroup);
        currentGroup = [cand];
      }
    }
    if (currentGroup.length > 0) groups.push(currentGroup);

    for (const group of groups) {
      if (options?.signal?.aborted) throw cancelled(spec);
      if (group.length === 1) {
        await sortSingleItem(group[0]!.item, [group[0]!.window]);
        continue;
      }
      const expectedIds = new Set(group.map((g) => g.item.item_id));
      let fallbackEntries: typeof group = [];
      try {
        const res = await deps.models.run(
          'sort',
          { policy_prompt: batchPolicyPrompt, items: group.map((g) => g.window) },
          { ...(options?.signal ? { signal: options.signal } : {}), priority: 'background' },
        );
        const parsed = parseBatchVerdicts(res.output, expectedIds);
        const judgeVersion = computeJudgeVersion(batchPolicyPrompt, res.model_short_name);
        for (const entry of group) {
          const v = parsed.get(entry.item.item_id);
          if (v) {
            verdicts.push({
              item_id: entry.item.item_id,
              judged_hash: entry.item.body_hash,
              level: v.level,
              judge_version: judgeVersion,
              model: res.model_short_name,
              reason: v.reason,
              windows_evaluated: 1,
            });
          } else {
            fallbackEntries.push(entry);
          }
        }
      } catch (err) {
        if (options?.signal?.aborted || (isModelCallError(err) && err.kind === 'cancelled')) {
          throw err;
        }
        if (
          isModelCallError(err) &&
          (err.kind === 'bad_output' || err.kind === 'provider_error' || err.kind === 'stalled')
        ) {
          fallbackEntries = group;
        } else {
          throw err;
        }
      }
      // Isolate any missing/bad_output/error items by judging them individually.
      for (const entry of fallbackEntries) {
        await sortSingleItem(entry.item, [entry.window]);
      }
    }

    for (const entry of individual) {
      await sortSingleItem(entry.item, entry.windows);
    }

    return { verdicts, undecided };
  },
});
