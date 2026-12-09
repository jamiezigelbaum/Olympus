import { readFile } from 'node:fs/promises';
import { expect, test } from '../../../../testkit.ts';
import {
  DEFAULT_LIMITS,
  JUDGE_REPLY_FORMAT,
  JUDGE_TIER_WORDS,
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  ModelCallError,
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
import { createSortStage } from '../../src/privacy/index.ts';

const contextWindow = 2 * DEFAULT_LIMITS.ANSWER_CONTEXT_RESERVE_TOKENS;
const model: ModelSpec = {
  short_name: 'fixture-judge',
  provider: 'fixture-provider',
  provider_model_id: 'fixture-model',
  trust_kind: 'local',
  trust_label: 'on this computer',
  context_window: contextWindow,
  capabilities: { structured_output: true },
};
const item: SortStageItem = {
  item_id: 'garden-notice',
  body_hash: 'garden-notice-hash',
  title: 'Garden hours',
  body_text: 'The garden opens at dawn.',
};
const policy = 'Keep medical records Secure. Community notices are Private.';

function decide(input: SortJobInput): SortJobOutput {
  return {
    verdicts: input.items.map(({ item_id, window_index }) => ({
      item_id,
      window_index,
      level: LEVEL_PRIVATE,
      reason: 'Public notice',
    })),
  };
}

function fixtureError(kind: 'bad_output' | 'provider_error') {
  return new ModelCallError(kind, {
    kind,
    provider: model.provider,
    model_short_name: model.short_name,
    retryable: kind === 'provider_error',
  });
}

function sortFixture(reply: (input: SortJobInput) => SortJobOutput, ownerPolicy = policy) {
  const calls: SortJobInput[] = [];
  const models: ModelRouter = {
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      expect<ModelJob>(job).toBe('sort');
      const request = input as SortJobInput;
      calls.push(request);
      return {
        job,
        output: reply(request) as ModelJobOutputMap[J],
        model_short_name: model.short_name,
        provider: model.provider,
        latency_ms: 0,
        spend: { bucket: model.provider, cost_microusd: 0 },
      };
    },
    getActiveModel: (job) => (job === 'sort' ? model : null),
    listJobAssignments: () => [{ job: 'sort', active: model, chain: [model], reason: 'fixture' }],
  };
  const stage = createSortStage({
    models,
    limits: DEFAULT_LIMITS,
    getPolicyPrompt: () => ownerPolicy,
  });
  return { stage, calls };
}

test('must-hold: a decided verdict carries its judged hash and model', async () => {
  const { stage, calls } = sortFixture(decide);
  const result = await stage.sort([item]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.policy_prompt).toContain(policy);
  expect(calls[0]?.items[0]?.text).toBe(item.body_text);
  expect(result.undecided).toEqual([]);
  expect(result.verdicts).toHaveLength(1);
  const verdict = result.verdicts[0];
  expect(verdict?.item_id).toBe(item.item_id);
  expect(verdict?.judged_hash).toBe(item.body_hash);
  expect(verdict?.level).toBe(LEVEL_PRIVATE);
  expect(verdict?.model).toBe(model.short_name);
  expect(verdict?.judge_version).toBeTruthy();
});

test('must-hold: an omitted verdict stays pending', async () => {
  const { stage, calls } = sortFixture(() => ({ verdicts: [] }));
  const result = await stage.sort([item]);
  expect(calls).toHaveLength(1);
  expect(result.verdicts).toEqual([]);
  expect(result.undecided).toEqual([
    { item_id: item.item_id, judged_hash: item.body_hash, kind: 'missing' },
  ]);
});

test('must-hold: unparseable model output stays pending', async () => {
  const malformed = (input: SortJobInput): SortJobOutput => {
    const { verdicts } = decide(input);
    return {
      verdicts: verdicts.map((verdict) => ({
        ...verdict,
        level: LEVEL_SECRET as never,
      })),
    };
  };
  const badOutput = () => {
    throw fixtureError('bad_output');
  };
  for (const reply of [malformed, badOutput]) {
    const { stage, calls } = sortFixture(reply);
    const result = await stage.sort([item]);
    expect(calls).toHaveLength(1);
    expect(result.verdicts).toEqual([]);
    expect(result.undecided).toEqual([
      { item_id: item.item_id, judged_hash: item.body_hash, kind: 'bad_output' },
    ]);
  }
});

test('must-hold: a provider error leaves no verdict for the queue to settle', async () => {
  const failure = fixtureError('provider_error');
  const { stage, calls } = sortFixture(() => {
    throw failure;
  });
  const result = await stage.sort([item]).catch((error: unknown) => error);
  expect(calls).toHaveLength(1);
  expect(result instanceof ModelCallError && result.kind).toBe(failure.kind);
});

test('must-hold: an overlong item stays pending without sending an excerpt', async () => {
  const { stage, calls } = sortFixture(decide);
  const body_text = 'Garden hours and volunteer schedules. '.repeat(contextWindow);
  const result = await stage.sort([{ ...item, body_text }]);
  expect(calls).toEqual([]);
  expect(result.verdicts).toEqual([]);
  expect(result.undecided).toHaveLength(1);
  expect(result.undecided[0]?.item_id).toBe(item.item_id);
  expect(result.undecided[0]?.judged_hash).toBe(item.body_hash);
});

test('must-hold: the judge prompt maps v1 levels in one pass', async () => {
  // SNIFFER_SYSTEM_PROMPT from v1-archive:src/workers/classification/sniffer.ts.
  const original = await readFile(new URL('./v1-sort-prompt.txt', import.meta.url), 'utf8');
  const oldLowest = ['pers', 'onal'].join('');
  const oldLevels = new RegExp(`\\b(${oldLowest}|private)\\b`, 'gi');
  const expected = original.replace(oldLevels, (word) => {
    const mapped = word.toLowerCase() === oldLowest ? 'private' : 'secure';
    if (word === word.toUpperCase()) return mapped.toUpperCase();
    if (word === word.toLowerCase()) return mapped;
    return mapped[0]!.toUpperCase() + mapped.slice(1);
  });

  const { stage, calls } = sortFixture(decide, '');
  await stage.sort([item]);
  expect(calls).toHaveLength(1);
  const prompt = calls[0]?.policy_prompt;
  expect(prompt?.toLowerCase()).not.toContain(oldLowest);
  // The format and the amended wording have their own must-holds below.
  const carriedProse = prompt
    ?.trimEnd()
    .replaceAll('secureKind', 'privateKind')
    .replace('Substantive secure disclosures', 'Substantive private disclosures')
    .split('\n')
    .slice(0, -1);
  expect(carriedProse).toEqual(expected.trimEnd().split('\n').slice(0, -1));
});

test('must-hold: the sent sort prompt ends with the sole contract reply format', async () => {
  const words = Object.keys(JUDGE_TIER_WORDS).join('|');
  const tierList = new RegExp(
    '\\b(' + words + ')\\b["\`\\x27]?\\s*(?:[|/,]|\\bor\\b)\\s*["\`\\x27]?\\b(' + words + ')\\b',
    'i',
  );
  for (const ownerPolicy of ['', policy]) {
    const { stage, calls } = sortFixture(decide, ownerPolicy);
    await stage.sort([item]);
    expect(calls).toHaveLength(1);
    const lines = calls[0]!.policy_prompt.trimEnd().split('\n');
    expect(lines.pop()).toBe(JUDGE_REPLY_FORMAT);
    const prose = lines.join('\n');
    expect(prose).toContain(ownerPolicy);
    expect(prose).not.toMatch(/"tier"\s*:/);
    expect(prose).not.toMatch(tierList);
  }
});

test('must-hold: the sent sort prompt uses Private only as the lowest level', async () => {
  const { stage, calls } = sortFixture(decide, '');
  await stage.sort([item]);
  expect(calls).toHaveLength(1);
  const prompt = calls[0]!.policy_prompt;
  const outsideLevelNames = prompt
    .replace(/^PRIVATE means /m, 'means ')
    .replace(/\bdefault to Private\b/g, 'default to the lowest level')
    .replace(/\bcan be Private\b/g, 'can be at the lowest level')
    .replace(/("tier"\s*:\s*")private(")/, '$1$2');
  expect(outsideLevelNames.match(/[\w-]*private[\w-]*/gi) ?? []).toEqual([]);
  const prose = prompt.trimEnd().split('\n').slice(0, -1).join('\n');
  expect(prose).toMatch(/\bsecureKind\b/);
  expect(prose).toMatch(/substantive secure disclosures/i);
});
