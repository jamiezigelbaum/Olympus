// Class tests and door (all use loopback HTTP through the package exports):
// sort follows the carried judge prompt — ModelRouter.run('sort')
// Tinfoil decisions encode the same sort job — ModelRouter.run('sort')
// sort decode failures carry no reply text — ModelRouter.run('sort')
import { isDeepStrictEqual } from 'node:util';
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  ModelCallError,
  type ModelSpendLedger,
  type SortJobInput,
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
  'Output ONLY one JSON object with exactly one verdict for the supplied item index:',
  '{"verdicts":[{"i":1,"category":"work","ownRecord":true|false,"privateKind":"none",',
  `"confidence":<number from 0 to 1>,"tier":"${judgeVerdict.tier}"|"private"}]}`,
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
        return output.verdicts.map(({ item_id, window_index, level }) => ({
          item_id,
          window_index,
          level,
        }));
      } catch (error) {
        if (error instanceof ModelCallError) return error;
        throw error;
      }
    },
    models,
    decisions,
  };
}

function verdict({ item_id, window_index }: (typeof input.items)[number], level: SortVerdictLevel) {
  return { item_id, window_index, level };
}

// Required fields and value rules from v1-archive's parseSnifferBatchResponse.
// The round requires both record fields even on the more restrictive wire tier.
const wrongValues = {
  i: ['1', 0.5],
  category: [false],
  ownRecord: ['false'],
  privateKind: [false, 'work'],
  confidence: ['1', -1, 2],
  tier: [false, 'maybe'],
} satisfies Record<keyof typeof judgeVerdict, unknown[]>;

test('must-hold: sort follows the carried judge prompt', async () => {
  const cases: { name: string; text: string; expected?: ReturnType<typeof verdict>[] }[] = [];
  for (const [tier, level] of [
    [judgeVerdict.tier, LEVEL_PRIVATE],
    ['private', LEVEL_SECURE],
  ] as const) {
    const complete = { ...judgeVerdict, tier };
    const second = { ...judgeVerdict, i: 2 };
    cases.push({
      name: `${tier}: complete verdicts`,
      text: reply([complete, second]),
      expected: [verdict(park, level), verdict(library, LEVEL_PRIVATE)],
    });
    for (const [field, values] of Object.entries(wrongValues)) {
      cases.push({
        name: `${tier}: missing ${field} on the second verdict`,
        text: reply([second, { ...complete, [field]: undefined }]),
      });
      for (const value of values) {
        cases.push({
          name: `${tier}: ${field} = ${JSON.stringify(value)}`,
          text: reply([{ ...complete, [field]: value }, second]),
        });
      }
    }
  }

  const second = { ...judgeVerdict, i: 2 };
  const whole = reply([judgeVerdict, second]);
  cases.push(
    { name: 'missing verdicts array', text: '{}' },
    {
      name: 'legacy restrictive verdict missing both record fields',
      text: reply([{ i: 1, tier: 'private', category: 'work', confidence: 1 }, second]),
    },
    { name: 'missing item index', text: reply([judgeVerdict]) },
    {
      name: 'extra item index',
      text: reply([judgeVerdict, second, { ...second, i: batch.items.length + 1 }]),
    },
    { name: 'duplicate item index', text: reply([judgeVerdict, judgeVerdict]) },
    { name: 'out-of-range item index', text: reply([{ ...judgeVerdict, i: 0 }, second]) },
    {
      name: 'native v2 verdict shape',
      text: reply([
        { ...verdict(park, LEVEL_PRIVATE), reason: 'Incompatible reply shape' },
        { ...verdict(library, LEVEL_SECURE), reason: 'Incompatible reply shape' },
      ]),
    },
    { name: 'prose before the object', text: `Here are the verdicts: ${whole}` },
    {
      name: 'fenced JSON',
      text: '  ```json\n' + whole + '\n```  ',
      expected: [verdict(park, LEVEL_PRIVATE), verdict(library, LEVEL_PRIVATE)],
    },
    {
      name: 'lowest tier requires a known category',
      text: reply([{ ...judgeVerdict, category: 'unlisted' }, second]),
    },
    {
      name: 'restrictive tier accepts an unlisted category string',
      text: reply([{ ...judgeVerdict, tier: 'private', category: 'unlisted' }, second]),
      expected: [verdict(park, LEVEL_SECURE), verdict(library, LEVEL_PRIVATE)],
    },
    {
      name: 'lowest tier cannot release a private conversation',
      text: reply([{ ...judgeVerdict, privateKind: 'family' }, second]),
    },
    {
      name: 'a protected record resolves to Secure',
      text: reply([{ ...judgeVerdict, ownRecord: true, privateKind: 'financial' }, second]),
      expected: [verdict(park, LEVEL_SECURE), verdict(library, LEVEL_PRIVATE)],
    },
  );

  const { models, runSort, server } = await sortFixture();
  try {
    const results = [];
    for (const { name, text, expected } of cases) {
      const result = await runSort(models, batch, chat(text));
      const actual = result instanceof ModelCallError ? result.kind : result;
      const wanted = expected ?? 'bad_output';
      if (!isDeepStrictEqual(actual, wanted)) {
        const observed = typeof actual === 'string' ? actual : 'verdicts';
        const wantedKind = typeof wanted === 'string' ? wanted : 'matching verdicts';
        results.push(`${name}: expected ${wantedKind}, got ${observed}`);
      }
    }
    const requests = server.requests.filter(({ method }) => method === 'POST');
    expect(requests).toHaveLength(cases.length);
    for (const { body } of requests) {
      const request = JSON.parse(body);
      const prompts = request.messages.filter(({ role }: { role: string }) => role === 'system');
      expect(prompts.map(({ content }: { content: string }) => content)).toEqual([policy_prompt]);
      expect(request.response_format?.type).not.toBe('json_schema');
      expect(request.response_format?.json_schema).toBeUndefined();
      expect(request.response_format?.schema).toBeUndefined();
    }
    expect(results).toEqual([]);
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
      results.push({ name, result: result instanceof ModelCallError ? result.kind : result });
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
        result: typeof expected === 'number' ? [verdict(park, expected)] : expected,
      })),
    );
    const shipped = await loadModelsRegistry();
    const sortChain = shipped.jobs.sort;
    const shippedDecisions = sortChain.filter(({ provider }) => provider === 'tinfoil');
    expect(shippedDecisions).toHaveLength(1);
    expect(sortChain.at(-1)).toBe(shippedDecisions[0]);
    expect(sortChain.at(-1)?.quirks?.tinfoil_endpoint).toBe('decisions');
  } finally {
    await server.close();
  }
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
        body: `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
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
        kind: result instanceof ModelCallError ? result.kind : 'accepted',
        echoesCanary: texts.some((text) => text.includes(canary)),
      });
    }
    const echoes = results.filter(({ echoesCanary }) => echoesCanary);
    expect(echoes).toEqual([]);
    const wrongKinds = results.filter(({ kind }) => kind !== 'bad_output');
    if (wrongKinds.length > 0) fail(JSON.stringify(wrongKinds));
  } finally {
    await server.close();
  }
});
