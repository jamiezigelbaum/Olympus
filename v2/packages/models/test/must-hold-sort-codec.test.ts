// Class tests and doors:
// sort follows the carried judge prompt — ModelRouter.run('sort'), loopback HTTP
// translated private tier returns the lowest level — ModelRouter.run('sort'), loopback HTTP
// private tier requires secureKind none — ModelRouter.run('sort'), loopback HTTP
// Secure categories normalize before lookup — ModelRouter.run('sort'), loopback HTTP
// one bad sort entry leaves the others intact — ModelRouter.run('sort'), loopback HTTP
// sort reasons are listed categories — ModelRouter.run('sort'), loopback HTTP
// Tinfoil decisions encode the same sort job — ModelRouter.run('sort'), loopback HTTP
// sort decode failures carry no reply text — ModelRouter.run('sort'), loopback HTTP
// sort decode failures name undecided item indices — ModelRouter.run('sort'), loopback HTTP
// shipped sort excludes the decisions model — loadModelsRegistry()
import { isDeepStrictEqual } from 'node:util';
import {
  DEFAULT_LIMITS,
  JUDGE_CATEGORIES,
  JUDGE_REPLY_FORMAT,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  ModelCallError,
  type ModelSpendLedger,
  type SortJobInput,
  type SortVerdict,
  type SortVerdictLevel,
} from '@olympus/memory-core';
import {
  createModelRouter,
  createServerProvider,
  createTinfoilProvider,
  loadModelsRegistry,
  parseModelsYaml,
} from '@olympus/models';
import { expect, fail, test } from '../../../testkit.ts';
import { defaultOpenAIHandler, judgeVerdict, startFakeModelServer } from './helpers.ts';

const policy_prompt = [
  'Judge the item independently. Topic alone does not determine sensitivity.',
  'Output ONLY one JSON object with one verdict per supplied item index.',
  JUDGE_REPLY_FORMAT,
].join('\n');

const park = { item_id: 'park', window_index: 2, text: 'The park opens on Monday.' };
const library = { item_id: 'library', window_index: 0, text: 'The library hours changed.' };
const input: SortJobInput = { policy_prompt, items: [park] };
const batch: SortJobInput = { policy_prompt, items: [park, library] };

const reply = (verdicts: readonly unknown[]) => JSON.stringify({ verdicts });
const chat = (content: string) => JSON.stringify({ choices: [{ message: { content } }] });
const decision = (probabilities: readonly unknown[]) =>
  JSON.stringify({ answers: [{ type: 'choice', name: 'level', probabilities }] });
const privateChoice = { value: 'Private', probability: 1 };
const secureChoice = { value: 'Secure', probability: 0 };

const limits = DEFAULT_LIMITS;

async function sortFixture() {
  let response = '';
  let stream = false;
  const server = await startFakeModelServer((req, res) => {
    if (req.method !== 'POST') {
      defaultOpenAIHandler(req, res);
      return;
    }
    res.setHeader('content-type', stream ? 'text/event-stream' : 'application/json');
    res.end(response);
  });
  const registry = parseModelsYaml(`
models:
  text-fixture:
    provider: server
    provider_model_id: fixture-model
    trust_kind: provider_promise
    capabilities:
      structured_output: true
  decision-fixture:
    provider: tinfoil
    provider_model_id: fixture-model
    trust_kind: sealed_hardware
    capabilities:
      structured_output: true
    quirks:
      tinfoil_endpoint: decisions
      pricing_microusd_per_1m_in: 1
      pricing_microusd_per_1m_out: 0
jobs:
  sort: [text-fixture, decision-fixture]
`);
  let spent = 0;
  const spending: ModelSpendLedger = {
    async checkDailyCap(bucket) {
      return {
        bucket,
        allowed: spent < limits.PROVIDER_DAILY_CAP_MICROUSD,
        cap_microusd: limits.PROVIDER_DAILY_CAP_MICROUSD,
        spent_microusd: spent,
      };
    },
    async recordSpend(row) {
      spent += row.cost_microusd;
    },
  };
  const models = createModelRouter({
    registry,
    limits,
    providers: [createServerProvider({ baseUrl: server.baseUrl, limits })],
  });
  const decisions = createModelRouter({
    registry,
    limits,
    spending,
    providers: [
      createTinfoilProvider({
        apiKey: 'fixture-key',
        limits,
        clientFactory: () => ({
          ready: async () => undefined,
          fetch: (path, init) => fetch(new URL(String(path), server.baseUrl), init),
        }),
      }),
    ],
  });
  return {
    server,
    async runSort(router: typeof models, supplied: SortJobInput, body: string, sse = false) {
      response = body;
      stream = sse;
      try {
        const { output } = await router.run('sort', supplied);
        return output.verdicts;
      } catch (error) {
        if (error instanceof ModelCallError) return error;
        throw error;
      }
    },
    models,
    decisions,
  };
}

function verdict(
  { item_id, window_index }: (typeof input.items)[number],
  level: SortVerdictLevel,
  reason = judgeVerdict.category,
): SortVerdict {
  return { item_id, window_index, level, reason };
}

function levels(result: readonly SortVerdict[] | ModelCallError) {
  if (result instanceof ModelCallError) return result.kind;
  return result.map(({ item_id, window_index, level }) => ({ item_id, window_index, level }));
}

const streamChat = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`;

// Fields from the carried v1 parser, translated by the frozen judge reply contract.
const wrongValues = {
  i: ['1', 0.5],
  category: [false],
  ownRecord: ['false'],
  secureKind: [false, 'work'],
  confidence: ['1', -1, 2],
  tier: [false, 'maybe'],
} satisfies Record<keyof typeof judgeVerdict, unknown[]>;

test('must-hold: sort follows the carried judge prompt', async () => {
  const cases: { name: string; text: string; expected: SortVerdict[] }[] = [];
  const second = { ...judgeVerdict, i: 2 };
  const parkPrivate = verdict(park, LEVEL_PRIVATE);
  const libraryPrivate = verdict(library, LEVEL_PRIVATE);
  const parkSecure = verdict(park, LEVEL_SECURE);
  for (const [tier, expected] of [
    ['private', parkPrivate],
    ['secure', parkSecure],
  ] as const) {
    const complete = { ...judgeVerdict, tier };
    cases.push({
      name: `${tier}: complete verdicts`,
      text: reply([complete, second]),
      expected: [expected, libraryPrivate],
    });
    for (const [field, values] of Object.entries(wrongValues)) {
      cases.push({
        name: `${tier}: missing ${field}`,
        text: reply([second, { ...complete, [field]: undefined }]),
        expected: [libraryPrivate],
      });
      for (const value of values) {
        cases.push({
          name: `${tier}: ${field} = ${JSON.stringify(value)}`,
          text: reply([{ ...complete, [field]: value }, second]),
          expected: [libraryPrivate],
        });
      }
    }
  }

  const whole = reply([judgeVerdict, second]);
  cases.push(
    { name: 'missing verdicts array', text: '{}', expected: [] },
    {
      name: 'Secure verdict missing both record fields',
      text: reply([{ i: 1, tier: 'secure', category: 'work', confidence: 1 }, second]),
      expected: [parkSecure, libraryPrivate],
    },
    { name: 'missing item index', text: reply([judgeVerdict]), expected: [parkPrivate] },
    {
      name: 'extra item index',
      text: reply([judgeVerdict, second, { ...second, i: batch.items.length + 1 }]),
      expected: [parkPrivate, libraryPrivate],
    },
    {
      name: 'duplicate item index',
      text: reply([judgeVerdict, judgeVerdict, second]),
      expected: [libraryPrivate],
    },
    {
      name: 'out-of-range item index',
      text: reply([{ ...judgeVerdict, i: 0 }, second]),
      expected: [libraryPrivate],
    },
    {
      name: 'native v2 verdict shape',
      text: reply([
        { ...parkPrivate, reason: 'Incompatible reply shape' },
        { ...verdict(library, LEVEL_SECURE), reason: 'Incompatible reply shape' },
      ]),
      expected: [],
    },
    { name: 'prose before the object', text: `Here are the verdicts: ${whole}`, expected: [] },
    {
      name: 'fenced JSON',
      text: '  ```json\n' + whole + '\n```  ',
      expected: [parkPrivate, libraryPrivate],
    },
    {
      name: 'lowest tier requires a known category',
      text: reply([{ ...judgeVerdict, category: 'unlisted' }, second]),
      expected: [libraryPrivate],
    },
    {
      name: 'Secure accepts an unlisted category string',
      text: reply([{ ...judgeVerdict, tier: 'secure', category: 'unlisted' }, second]),
      expected: [verdict(park, LEVEL_SECURE, 'other'), libraryPrivate],
    },
    {
      name: 'lowest tier cannot release a protected conversation',
      text: reply([{ ...judgeVerdict, secureKind: 'family' }, second]),
      expected: [libraryPrivate],
    },
    {
      name: 'a protected record resolves to Secure',
      text: reply([{ ...judgeVerdict, ownRecord: true, secureKind: 'financial' }, second]),
      expected: [parkSecure, libraryPrivate],
    },
  );

  const { models, runSort, server } = await sortFixture();
  try {
    const mismatches = [];
    for (const { name, text, expected } of cases) {
      for (const sse of [false, true]) {
        const actual = await runSort(models, batch, sse ? streamChat(text) : chat(text), sse);
        if (!isDeepStrictEqual(actual, expected)) {
          mismatches.push({
            name,
            form: sse ? 'stream' : 'JSON',
            expected,
            actual: actual instanceof ModelCallError ? actual.kind : actual,
          });
        }
      }
    }
    const requests = server.requests.filter(({ method }) => method === 'POST');
    expect(requests).toHaveLength(cases.length * 2);
    for (const { body } of requests) {
      const request = JSON.parse(body);
      const prompts = request.messages.filter(({ role }: { role: string }) => role === 'system');
      expect(prompts.map(({ content }: { content: string }) => content)).toEqual([policy_prompt]);
      expect(request.response_format?.type).not.toBe('json_schema');
      expect(request.response_format?.json_schema).toBeUndefined();
      expect(request.response_format?.schema).toBeUndefined();
    }
    expect(mismatches).toEqual([]);
  } finally {
    await server.close();
  }
});

test('must-hold: translated private tier returns the lowest level', async () => {
  const { models, runSort, server } = await sortFixture();
  try {
    const result = await runSort(models, input, chat(reply([judgeVerdict])));
    expect(result).toEqual([verdict(park, LEVEL_PRIVATE)]);
  } finally {
    await server.close();
  }
});

test('must-hold: private tier requires secureKind none', async () => {
  const { models, runSort, server } = await sortFixture();
  try {
    const cases = [
      { entry: { ...judgeVerdict, secureKind: 'family' }, expected: [] },
      {
        entry: { ...judgeVerdict, secureKind: undefined, privateKind: 'none' },
        expected: [],
      },
      {
        entry: { ...judgeVerdict, ownRecord: true, secureKind: 'financial' },
        expected: [verdict(park, LEVEL_SECURE)],
      },
    ];
    const results = [];
    for (const { entry } of cases) {
      results.push(await runSort(models, input, chat(reply([entry]))));
    }
    expect(results).toEqual(cases.map(({ expected }) => expected));
  } finally {
    await server.close();
  }
});

test('must-hold: Secure categories normalize before lookup', async () => {
  const { models, runSort, server } = await sortFixture();
  try {
    const entries = [
      { ...judgeVerdict, tier: 'secure', category: '  WoRK  ' },
      { ...judgeVerdict, i: 2, tier: 'secure', category: '  MeNTaL - HeaLTH  ' },
    ];
    const normalized = await runSort(models, batch, chat(reply(entries)));
    expect(normalized).toEqual([
      verdict(park, LEVEL_SECURE, 'work'),
      verdict(library, LEVEL_SECURE, 'therapy'),
    ]);
    const lowest = { ...entries[0], tier: 'private' };
    const exactOnly = await runSort(models, input, chat(reply([lowest])));
    expect(exactOnly).toEqual([]);
  } finally {
    await server.close();
  }
});

test('must-hold: one bad sort entry leaves the others intact', async () => {
  const { models, runSort, server } = await sortFixture();
  try {
    const museum = { item_id: 'museum', window_index: 1, text: 'The museum has a new exhibit.' };
    const supplied = { policy_prompt, items: [park, library, museum] };
    const entries = [
      judgeVerdict,
      { ...judgeVerdict, i: 2, tier: 'fixture-invalid-tier' },
      { ...judgeVerdict, i: supplied.items.length },
    ];
    const result = await runSort(models, supplied, chat(reply(entries)));
    expect(result).toEqual([verdict(park, LEVEL_PRIVATE), verdict(museum, LEVEL_PRIVATE)]);
  } finally {
    await server.close();
  }
});

test('must-hold: sort reasons are listed categories', async () => {
  const { models, decisions, runSort, server } = await sortFixture();
  try {
    const categories = [...JUDGE_CATEGORIES, 'The sender wrote something only the judge saw.'];
    const reasons = [];
    for (const category of categories) {
      const entry = { ...judgeVerdict, ownRecord: true, secureKind: 'family', category };
      const secure = { ...entry, tier: 'secure' };
      const result = await runSort(models, input, chat(reply([secure])));
      reasons.push(result instanceof ModelCallError ? result.kind : result[0]?.reason);
    }
    const choices = [
      [privateChoice, secureChoice],
      [privateChoice, { ...secureChoice, probability: 1 }],
    ];
    for (const probabilities of choices) {
      const result = await runSort(decisions, input, decision(probabilities));
      reasons.push(result instanceof ModelCallError ? result.kind : result[0]?.reason);
    }
    expect(reasons).toEqual([...JUDGE_CATEGORIES, 'other', 'other', 'other']);
  } finally {
    await server.close();
  }
});

test('must-hold: Tinfoil decisions encode the same sort job', async () => {
  const cases = [
    {
      name: 'Private strictly leads',
      body: decision([privateChoice, secureChoice]),
      expected: LEVEL_PRIVATE,
    },
    {
      name: 'Secure leads',
      body: decision([
        { ...privateChoice, probability: 0 },
        { ...secureChoice, probability: 1 },
      ]),
      expected: LEVEL_SECURE,
    },
    {
      name: 'tie',
      body: decision([privateChoice, { ...secureChoice, probability: 1 }]),
      expected: LEVEL_SECURE,
    },
    { name: 'missing Private', body: decision([secureChoice]), expected: 'bad_output' },
    { name: 'missing Secure', body: decision([privateChoice]), expected: 'bad_output' },
    {
      name: 'missing number',
      body: decision([privateChoice, { value: 'Secure' }]),
      expected: 'bad_output',
    },
    {
      name: 'non-finite number',
      body: decision([privateChoice, { ...secureChoice, probability: 'overflow' }]).replace(
        '"overflow"',
        '1e999',
      ),
      expected: 'bad_output',
    },
  ];
  const { decisions, runSort, server } = await sortFixture();
  try {
    const results = [];
    for (const { name, body, expected } of cases) {
      const result = await runSort(decisions, input, body);
      results.push({ name, result: levels(result) });
    }
    const requests = server.requests.filter(({ method }) => method === 'POST');
    expect(requests).toHaveLength(cases.length);
    for (const { url, body } of requests) {
      expect(url).toBe('/v1/decisions');
      const { questions } = JSON.parse(body);
      expect(questions).toHaveLength(1);
      expect(questions[0].instructions).toBe(policy_prompt);
      expect(questions[0].choices.map(({ value }: { value: string }) => value)).toEqual([
        'Private',
        'Secure',
      ]);
    }
    expect(results).toEqual(
      cases.map(({ name, expected }) => ({
        name,
        result:
          typeof expected === 'number'
            ? [{ item_id: park.item_id, window_index: park.window_index, level: expected }]
            : expected,
      })),
    );
  } finally {
    await server.close();
  }
});

test('must-hold: shipped sort excludes the decisions model', async () => {
  const shipped = await loadModelsRegistry();
  expect(shipped.jobs.sort.map(({ short_name }) => short_name)).not.toContain(
    'tinfoil-decision-medium',
  );
});

test('must-hold: sort decode failures carry no reply text', async () => {
  const canary = 'fixture-canary-never-echo';
  const fields = Object.keys(wrongValues);
  const cases = fields.map((field) => ({
    name: `text verdict ${field}`,
    content: reply([{ ...judgeVerdict, [field]: canary }]),
  }));
  cases.push(
    {
      name: 'all text verdict fields',
      content: reply([Object.fromEntries(fields.map((field) => [field, canary]))]),
    },
    { name: 'text verdicts envelope', content: JSON.stringify({ verdicts: canary }) },
    { name: 'malformed text', content: canary },
  );
  const { models, decisions, runSort, server } = await sortFixture();
  try {
    const results = [];
    const replies = [
      ...cases.map(({ name, content }) => ({
        name,
        body: chat(content),
        router: models,
      })),
      ...cases.map(({ name, content }) => ({
        name: `streamed ${name}`,
        body: streamChat(content),
        router: models,
        sse: true,
      })),
      ...[
        { name: 'answers', body: JSON.stringify({ answers: canary }) },
        { name: 'probabilities', body: JSON.stringify({ answers: [{ probabilities: canary }] }) },
        {
          name: 'choice value',
          body: decision([{ ...privateChoice, value: canary }, secureChoice]),
        },
        {
          name: 'probability',
          body: decision([{ ...privateChoice, probability: canary }, secureChoice]),
        },
      ].map(({ name, body }) => ({ name: `decision ${name}`, body, router: decisions })),
    ];
    for (const fixture of replies) {
      const sse = 'sse' in fixture;
      const result = await runSort(fixture.router, input, fixture.body, sse);
      const texts = [];
      let error: unknown = result;
      while (error instanceof Error) {
        texts.push(error.message);
        error = error.cause;
      }
      if (typeof error === 'string') texts.push(error);
      results.push({
        name: fixture.name,
        kind:
          result instanceof ModelCallError ? result.kind : result.length ? 'accepted' : 'omitted',
        indexMissing:
          result instanceof ModelCallError &&
          fixture.name.endsWith('text verdict tier') &&
          !texts.some((text) => /\bindex\s+0\b/i.test(text)),
        echoesCanary: texts.some((text) => text.includes(canary)),
      });
    }
    const echoes = results.filter(({ echoesCanary }) => echoesCanary);
    expect(echoes).toEqual([]);
    expect(results.filter(({ indexMissing }) => indexMissing)).toEqual([]);
    const wrongKinds = results.filter(({ name, kind }) => {
      if (name.startsWith('decision ')) return kind !== 'bad_output';
      return kind !== 'bad_output' && kind !== 'omitted';
    });
    if (wrongKinds.length > 0) fail(JSON.stringify(wrongKinds));
  } finally {
    await server.close();
  }
});

test('must-hold: sort decode failures name undecided item indices', async () => {
  const { models, decisions, runSort, server } = await sortFixture();
  try {
    const cases = [
      {
        name: 'one-item decisions, malformed JSON',
        router: decisions,
        supplied: input,
        body: '{',
        sse: false,
        indices: [0],
      },
      {
        name: 'one-item decisions, missing probability',
        router: decisions,
        supplied: input,
        body: decision([privateChoice]),
        sse: false,
        indices: [0],
      },
      {
        name: 'batch text, missing chat envelope',
        router: models,
        supplied: batch,
        body: '{}',
        sse: false,
        indices: [0, 1],
      },
      {
        name: 'batch text, malformed stream event',
        router: models,
        supplied: batch,
        body: 'data: {\n\n',
        sse: true,
        indices: [0, 1],
      },
    ];
    const actual = [];
    for (const { name, router, supplied, body, sse } of cases) {
      const result = await runSort(router, supplied, body, sse);
      if (!(result instanceof ModelCallError)) fail(`${name}: expected a decode failure`);
      // These indices refer to input positions, independent of the items' window indices.
      const positions =
        result.message.match(
          /\b(?:index|indices|indexes)\b[^\d]*(\d+(?:(?:\s*[,;&]\s*|\s+and\s+)(?:index\s+)?\d+)*)/gi,
        ) ?? [];
      const indices = positions.flatMap((part) => (part.match(/\d+/g) ?? []).map(Number));
      actual.push({ name, kind: result.kind, indices });
    }
    expect(actual).toEqual(
      cases.map(({ name, indices }) => ({ name, kind: 'bad_output', indices })),
    );
  } finally {
    await server.close();
  }
});
