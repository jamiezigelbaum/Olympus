import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TurnFacts } from '@olympus/memory-core';
import { expect, test } from '../../../testkit.ts';
import type { GateCaller } from '../src/contracts.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type ApiErrorResponse,
  type ManageOperation,
  type ManageRequest,
  type ManageResponse,
  type VerbListRequest,
  type VerbListResponse,
} from '../src/engine/api-types.ts';
import { request, responseJson, withEngine } from './engine-must-hold-fixture.ts';

const owner: TurnFacts = {
  session_id: 'owner-session',
  session_kind: 'owner_dm',
  sender_is_owner: true,
  supports_direct_send: false,
  approval_channel: 'approval_page',
};

const group: TurnFacts = {
  ...owner,
  session_id: 'group-session',
  session_kind: 'group',
  sender_is_owner: false,
};

const plugin = { surface: 'openclaw', label: 'Plugin' } as const;

async function expectBadRequest(response: Response) {
  const body = await responseJson<ApiErrorResponse>(response);
  expect(response.status).toBe(400);
  expect(body.ok).toBe(false);
  expect(body.error?.code).toBe('bad_request');
}

test('must-hold: every verb poll uses the current turn at the gate', async () => {
  const calls: GateCaller[] = [];
  const callId = 'synthetic-call';
  await withEngine(
    async (engine) => {
      const token = (await engine.tokens.issue(plugin)).token;
      const list = (turn: TurnFacts) =>
        request(engine.url, routes.verbList, token, {
          turn,
          input: { kind: 'items', call_id: callId },
        } satisfies VerbListRequest);
      const pending = await list(owner);
      expect(await pending.json()).toEqual({ status: 'running', call_id: callId });
      const completed = await list(owner);
      const done = await responseJson<VerbListResponse>(completed);
      expect(done).toEqual({
        status: 'done',
        kind: 'items',
        items: [],
        total_matching: 1,
        next_cursor: null,
      });
      const denied = await list(group);
      expect(await denied.json()).toEqual({
        status: 'done',
        kind: 'items',
        items: [],
        total_matching: 0,
        next_cursor: null,
      });
      expect(calls.map((caller) => caller.turn?.session_id)).toEqual([
        owner.session_id,
        owner.session_id,
        group.session_id,
      ]);
    },
    {
      dependencies: (deps) => ({
        ...deps,
        gate: {
          ...deps.gate,
          createGate(engine) {
            const inner = deps.gate.createGate(engine);
            return {
              ...inner,
              async list(caller) {
                calls.push(caller);
                if (calls.length === 1) return { status: 'running', call_id: callId };
                return {
                  status: 'done',
                  kind: 'items',
                  items: [],
                  total_matching: caller.turn?.sender_is_owner ? 1 : 0,
                  next_cursor: null,
                };
              },
            };
          },
        },
      }),
    },
  );
});

test('must-hold: malformed verb fields are rejected before dispatch', async () => {
  const dispatched: string[] = [];
  const badFilters = [
    { source: ['synthetic', false] },
    { account_id: 1 },
    { conversation_id: false },
    { conversation_query: [] },
    { folder: 1 },
    { person: [] },
    { author: false },
    { from_me: 'yes' },
    { parent_item_id: [] },
    { has_attachment: 'yes' },
    { media_kind: ['text', 'invalid'] },
    { date_field: 'invalid' },
    { after: 'yesterday' },
    { before: 'today' },
  ];
  const cases: ReadonlyArray<readonly [string, unknown]> = [
    ...badFilters.map((filter) => [routes.verbList, { kind: 'items', ...filter }] as const),
    ...badFilters.map((filter) => [routes.verbRead, { filter }] as const),
    ...badFilters.map((filter) => [routes.verbSearch, { query: 'synthetic', filter }] as const),
    ...badFilters.map((filter) => [routes.verbAnswer, { question: 'synthetic', filter }] as const),
    [routes.verbList, { kind: 'invalid' }],
    [routes.verbList, { group_by: 'invalid' }],
    [routes.verbList, { sort: 'invalid' }],
    [routes.verbList, { limit: 'one' }],
    [routes.verbList, { cursor: 1 }],
    [routes.verbList, { call_id: [] }],
    [routes.verbRead, { item_ids: ['synthetic', 1] }],
    [routes.verbRead, { conversation_id: 1 }],
    [routes.verbRead, { conversation_id: 'synthetic', last_n: 'one' }],
    [routes.verbRead, { filter: {}, order: 'invalid' }],
    [routes.verbRead, { filter: {}, cursor: 1 }],
    [routes.verbRead, { item_ids: ['synthetic'], send_to_owner: 'yes' }],
    [routes.verbRead, { item_ids: ['synthetic'], call_id: [] }],
    [routes.verbRead, { span: { item_id: 1, start_char: 0, end_char: 1 } }],
    [routes.verbRead, { span: { item_id: 'synthetic', start_char: '0', end_char: 1 } }],
    [routes.verbRead, { span: { item_id: 'synthetic', start_char: 0, end_char: '1' } }],
    [routes.verbRead, { span: { item_id: 'synthetic', start_char: 0, end_char: 1, widen: [] } }],
    [routes.verbSearch, { query: ['synthetic'] }],
    [routes.verbSearch, { query: 'synthetic', sort: 'invalid' }],
    [routes.verbSearch, { query: 'synthetic', limit: 'one' }],
    [routes.verbSearch, { query: 'synthetic', cursor: 1 }],
    [routes.verbSearch, { query: 'synthetic', call_id: [] }],
    [routes.verbAnswer, { question: ['synthetic'] }],
    [routes.verbAnswer, { question: 'synthetic', item_ids: [1] }],
    [routes.verbAnswer, { question: 'synthetic', conversation_id: [] }],
    [routes.verbAnswer, { question: 'synthetic', deep_read: 'yes' }],
    [routes.verbAnswer, { question: 'synthetic', call_id: [] }],
  ];
  await withEngine(
    async (engine) => {
      const token = (await engine.tokens.issue(plugin)).token;
      for (const [route, input] of cases) {
        await expectBadRequest(await request(engine.url, route, token, { input, turn: owner }));
      }
      expect(dispatched).toEqual([]);
    },
    {
      dependencies: (deps) => ({
        ...deps,
        gate: {
          ...deps.gate,
          createGate(engine) {
            const inner = deps.gate.createGate(engine);
            return {
              ...inner,
              list(caller, input) {
                dispatched.push('list');
                return inner.list(caller, input);
              },
              read(caller, input) {
                dispatched.push('read');
                return inner.read(caller, input);
              },
              search(caller, input) {
                dispatched.push('search');
                return inner.search(caller, input);
              },
              answer(caller, input) {
                dispatched.push('answer');
                return inner.answer(caller, input);
              },
            };
          },
        },
      }),
    },
  );
});

test('must-hold: concurrent acknowledged policy patches both persist', async () => {
  await withEngine(async (engine, dir) => {
    const token = (await engine.tokens.issue(plugin)).token;
    const prompt = 'Keep synthetic records secure';
    const patch = (operation: ManageOperation) =>
      request(engine.url, routes.manage, token, {
        operation,
        turn: owner,
      } satisfies ManageRequest);
    const responses = await Promise.all([
      patch({ action: 'setup', op: 'set_policy', policy_prompt: prompt }),
      patch({ action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first' }),
    ]);
    for (const response of responses) {
      expect(response.ok).toBe(true);
      expect((await responseJson<ManageResponse>(response)).status).toBe('done');
    }
    const policy = JSON.parse(await readFile(join(dir, 'policy.json'), 'utf8'));
    expect([policy.policy_prompt, policy.secure_send_mode]).toEqual([prompt, 'ask_me_first']);
  });
});

test('must-hold: daemon serves reads through a real store', async () => {
  await withEngine(
    async (engine) => {
      const token = (await engine.tokens.issue(plugin)).token;
      const response = await request(engine.url, routes.verbList, token, {
        turn: owner,
        input: { kind: 'count' },
      } satisfies VerbListRequest);
      expect(response.ok).toBe(true);
      expect(await response.json()).toEqual({
        status: 'done',
        kind: 'count',
        total_matching: 0,
        exact_count: 0,
        next_cursor: null,
      });
    },
    {
      dependencies: (deps) => ({
        ...deps,
        createVerbs: (options) => ({
          ...deps.createVerbs(options),
          async list(scope) {
            const count = await options.store.countItems(scope, {});
            return {
              status: 'done',
              kind: 'count',
              total_matching: count.exact_count,
              exact_count: count.exact_count,
              next_cursor: null,
            };
          },
        }),
      }),
    },
  );
});

test('must-hold: anonymous health reports only engine availability', async () => {
  await withEngine(async (engine) => {
    const response = await request(engine.url, routes.health);
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ status: 'ok' });
  });
});
