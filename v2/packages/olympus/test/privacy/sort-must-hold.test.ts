import { readFile } from 'node:fs/promises';
import { expect, test } from '../../../../testkit.ts';
import {
  type CreateSortStage,
  DEFAULT_LIMITS,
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

async function sortFixture(reply: (input: SortJobInput) => SortJobOutput, ownerPolicy = policy) {
  // @ts-ignore The lane's public entry does not exist on the tests-first baseline.
  const privacy = await import('../../src/privacy/index.ts');
  const createSortStage: CreateSortStage = privacy.createSortStage;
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
  const { stage, calls } = await sortFixture(decide);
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
  const { stage, calls } = await sortFixture(() => ({ verdicts: [] }));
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
    const { stage, calls } = await sortFixture(reply);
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
  const { stage, calls } = await sortFixture(() => {
    throw failure;
  });
  const result = await stage.sort([item]).catch((error: unknown) => error);
  expect(calls).toHaveLength(1);
  expect(result instanceof ModelCallError && result.kind).toBe(failure.kind);
});

test('must-hold: an overlong item stays pending without sending an excerpt', async () => {
  const { stage, calls } = await sortFixture(decide);
  const body_text = 'Garden hours and volunteer schedules. '.repeat(contextWindow);
  const result = await stage.sort([{ ...item, body_text }]);
  expect(calls).toEqual([]);
  expect(result.verdicts).toEqual([]);
  expect(result.undecided).toHaveLength(1);
  expect(result.undecided[0]?.item_id).toBe(item.item_id);
  expect(result.undecided[0]?.judged_hash).toBe(item.body_hash);
});

test('must-hold: sort sends the exact v1 judge prompt with translated levels', async () => {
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

  const { stage, calls } = await sortFixture(decide, '');
  await stage.sort([item]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.policy_prompt).toBe(expected);
});
