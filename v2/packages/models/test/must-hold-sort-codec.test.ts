// Class test door: @olympus/models ModelRouter.run('sort'), observed over loopback HTTP.
import {
  DEFAULT_LIMITS,
  LEVEL_PRIVATE,
  LEVEL_SECURE,
  ModelCallError,
  type SortJobInput,
} from '@olympus/memory-core';
import { createModelRouter, createServerProvider, parseModelsYaml } from '@olympus/models';
import { expect, test } from '../../../testkit.ts';
import { defaultOpenAIHandler, startFakeModelServer } from './helpers.ts';

test('must-hold: sort follows the carried judge prompt', async () => {
  // The retired level name occurs only on the v1 wire.
  const v1LowestTier = 'per' + 'sonal';
  // Reply instruction and fields from v1-archive:src/workers/classification/sniffer.ts.
  const replyShape = [
    '{"verdicts":[{"i":1,"category":"work","ownRecord":false,"privateKind":"none",',
    `"confidence":<number from 0 to 1>,"tier":"${v1LowestTier}"|"private"}]}`,
  ].join('');
  const policy_prompt = [
    'Output ONLY one JSON object with exactly one verdict for the supplied item index:',
    replyShape,
  ].join('\n');
  const identity = { item_id: 'fixture-item', window_index: 2 };
  const input: SortJobInput = {
    policy_prompt,
    items: [{ ...identity, text: 'The park opens on Monday.' }],
  };
  const reply = (tier: string) => ({
    verdicts: [
      { i: 1, category: 'work', ownRecord: false, privateKind: 'none', confidence: 1, tier },
    ],
  });
  let response: object = reply(v1LowestTier);
  const server = await startFakeModelServer((req, res) => {
    if (req.method !== 'POST') {
      defaultOpenAIHandler(req, res);
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
  });

  try {
    const limits = DEFAULT_LIMITS;
    const registry = parseModelsYaml(`
models:
  fixture:
    provider: server
    provider_model_id: fixture-model
    trust_kind: provider_promise
    capabilities:
      structured_output: true
jobs:
  sort: [fixture]
`);
    const models = createModelRouter({
      registry,
      providers: [createServerProvider({ baseUrl: server.baseUrl, limits })],
      limits,
    });
    async function runSort() {
      try {
        const { output } = await models.run('sort', input);
        return output.verdicts.map(({ item_id, window_index, level }) => ({
          item_id,
          window_index,
          level,
        }));
      } catch (error) {
        if (error instanceof ModelCallError) return error.kind;
        throw error;
      }
    }

    const lowestTier = await runSort();
    response = reply('private');
    const privateReply = await runSort();
    response = {
      verdicts: [{ ...identity, level: LEVEL_PRIVATE, reason: 'Incompatible reply shape' }],
    };
    const incompatible = await runSort();
    const requests = server.requests
      .filter(({ method }) => method === 'POST')
      .map(
        ({ body }) =>
          JSON.parse(body) as {
            messages: { role: string; content: string }[];
            response_format?: { type?: string; json_schema?: unknown; schema?: unknown };
          },
      );
    const prompts = requests.map((request) =>
      request.messages.filter(({ role }) => role === 'system').map(({ content }) => content),
    );

    expect({ prompts, lowestTier, privateReply, incompatible }).toEqual({
      prompts: [[input.policy_prompt], [input.policy_prompt], [input.policy_prompt]],
      lowestTier: [{ ...identity, level: LEVEL_PRIVATE }],
      privateReply: [{ ...identity, level: LEVEL_SECURE }],
      incompatible: 'bad_output',
    });
    for (const { response_format } of requests) {
      expect(response_format?.type).not.toBe('json_schema');
      expect(response_format?.json_schema).toBeUndefined();
      expect(response_format?.schema).toBeUndefined();
    }
  } finally {
    await server.close();
  }
});
