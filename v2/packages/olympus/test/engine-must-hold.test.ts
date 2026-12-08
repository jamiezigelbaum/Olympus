import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createPrivateReadScope, type CallerContext, type TurnFacts } from '@olympus/memory-core';
import { expect, test } from '../../../testkit.ts';
import {
  ENGINE_V1_ROUTES as routes,
  type ApiErrorResponse,
  type DecideApprovalRequest,
  type IngestRequest,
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
  const calls: CallerContext[] = [];
  const callId = 'synthetic-call';
  await withEngine(async (engine) => {
    const token = (await engine.tokens.issue(plugin)).token;
    const list = (turn: TurnFacts) => request(engine.url, routes.verbList, token, {
      turn,
      input: { kind: 'items', call_id: callId },
    } satisfies VerbListRequest);
    const pending = await list(owner);
    expect(await pending.json()).toEqual({ status: 'running', call_id: callId });
    const completed = await list(owner);
    const done = await responseJson<VerbListResponse>(completed);
    expect(done).toEqual({
      status: 'done', kind: 'items', items: [], total_matching: 1, next_cursor: null,
    });
    const denied = await list(group);
    expect(await denied.json()).toEqual({
      status: 'done', kind: 'items', items: [], total_matching: 0, next_cursor: null,
    });
    expect(calls.map((caller) => caller.session_id)).toEqual([
      owner.session_id, owner.session_id, group.session_id,
    ]);
  }, {
    dependencies: (deps) => ({
      ...deps,
      gate: {
        ...deps.gate,
        async list(_verbs, caller) {
          calls.push(caller);
          if (calls.length === 1) return { status: 'running', call_id: callId };
          return {
            status: 'done',
            kind: 'items',
            items: [],
            total_matching: caller.sender_is_owner ? 1 : 0,
            next_cursor: null,
          };
        },
      },
    }),
  });
});

test('must-hold: every management action obeys the gate', async () => {
  const visits: Array<{ caller: CallerContext; operation: ManageOperation }> = [];
  const denied = { status: 'running', call_id: 'gate-withheld' } as const;
  const needsApproval = {
    status: 'done',
    action: 'setup',
    summary: 'Owner approval required',
    approval_required: {
      approval_id: 'synthetic-approval',
      approval_url: '/approval',
      expires_at: 1,
      summary: 'Approve policy lowering',
    },
  } as const satisfies ManageResponse;
  await withEngine(async (engine) => {
    const issued = await engine.tokens.issue(plugin);
    const operations = [
      { action: 'status' },
      { action: 'doctor' },
      { action: 'setup', op: 'set_policy', policy_prompt: 'Synthetic policy' },
      { action: 'setup', op: 'open_dashboard_link' },
      { action: 'setup', op: 'set_limit', limit_name: 'LIST_DEFAULT_LIMIT', limit_value: 1 },
      { action: 'setup', op: 'register_secure_agent', agent_name: 'Synthetic agent' },
      { action: 'setup', op: 'revoke_secure_agent', account_id: issued.record.id },
      { action: 'privacy', op: 'list_rules' },
      { action: 'people', op: 'list' },
      { action: 'models', op: 'show' },
      { action: 'undo', change_id: 'synthetic-change' },
    ] as const satisfies readonly ManageOperation[];
    const manage = async (operation: ManageOperation, turn: TurnFacts) => {
      const body: ManageRequest = { operation, turn };
      return request(engine.url, routes.manage, issued.token, body);
    };
    const deniedTurns = [{ ...group, sender_is_owner: true }, { ...owner, sender_is_owner: false }];
    for (const turn of deniedTurns) {
      for (const operation of operations) {
        const response = await manage(operation, turn);
        expect(visits.at(-1)).toEqual({
          caller: {
            ...turn,
            surface: issued.record.surface,
            surface_token_id: issued.record.id,
            is_secure_model_agent: false,
          },
          operation,
        });
        expect(await response.json()).toEqual(denied);
      }
    }
    const stricter = await manage({
      action: 'setup', op: 'set_policy', secure_send_mode: 'ask_me_first',
    }, owner);
    expect((await responseJson<ManageResponse>(stricter)).status).toBe('done');
    const lowering = await manage({
      action: 'setup', op: 'set_policy', secure_send_mode: 'send_it',
    }, owner);
    expect(await lowering.json()).toEqual(needsApproval);
    const policy = JSON.parse(await readFile(join(engine.dataDir, 'policy.json'), 'utf8'));
    expect(policy.secure_send_mode).toBe('ask_me_first');
    const cli = await engine.tokens.issue({ surface: 'cli', label: 'Untrusted CLI' });
    const attempted = await request(engine.url, routes.manage, cli.token, {
      operation: { action: 'setup', op: 'set_policy', policy_prompt: 'Untrusted policy' },
      turn: owner,
    } satisfies ManageRequest);
    expect(await attempted.json()).toEqual(denied);
    expect(visits.at(-1)?.caller.sender_is_owner).toBe(false);
  }, {
    dependencies: (deps) => ({
      ...deps,
      gate: {
        ...deps.gate,
        async manage(
          caller: CallerContext,
          operation: ManageOperation,
          execute: () => Promise<ManageResponse>,
          context: { currentSecureSendMode: string },
        ): Promise<ManageResponse> {
          visits.push({ caller, operation });
          if (!caller.sender_is_owner || caller.session_kind === 'group') return denied;
          if (
            operation.action === 'setup' && operation.op === 'set_policy' &&
            operation.secure_send_mode === 'send_it' &&
            context.currentSecureSendMode === 'ask_me_first'
          ) {
            return needsApproval;
          }
          return execute();
        },
      },
    }),
  });
});

test('must-hold: malformed verb fields are rejected before dispatch', async () => {
  const dispatched: string[] = [];
  const badFilters = [
    { source: ['synthetic', false] }, { account_id: 1 }, { conversation_id: false },
    { conversation_query: [] }, { folder: 1 }, { person: [] }, { author: false },
    { from_me: 'yes' }, { parent_item_id: [] }, { has_attachment: 'yes' },
    { media_kind: ['text', 'invalid'] }, { date_field: 'invalid' },
    { after: 'yesterday' }, { before: 'today' },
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
  await withEngine(async (engine) => {
    const token = (await engine.tokens.issue(plugin)).token;
    for (const [route, input] of cases) {
      await expectBadRequest(await request(engine.url, route, token, { input, turn: owner }));
    }
    expect(dispatched).toEqual([]);
  }, {
    dependencies: (deps) => ({
      ...deps,
      gate: {
        ...deps.gate,
        list(...args) {
          dispatched.push('list');
          return deps.gate.list(...args);
        },
        read(...args) {
          dispatched.push('read');
          return deps.gate.read(...args);
        },
        search(...args) {
          dispatched.push('search');
          return deps.gate.search(...args);
        },
        answer(...args) {
          dispatched.push('answer');
          return deps.gate.answer(...args);
        },
      },
    }),
  });
});

test('must-hold: malformed ingest items reject the entire batch before dispatch', async () => {
  const delivered: IngestRequest[] = [];
  await withEngine(async (engine) => {
    const source = 'synthetic-push';
    const token = (await engine.tokens.issue({
      surface: 'cli', label: 'Push fixture', scope: 'ingest', ingest_source: source,
    })).token;
    const valid: IngestRequest = {
      account_id: 'synthetic-account',
      source,
      part: 'fixture',
      batch: {
        items: [{ part: 'fixture', external_id: 'valid', saved_at: 1, media_kind: 'text' }],
      },
    };
    const invalid = {
      ...valid,
      batch: { items: [...valid.batch.items, { ...valid.batch.items[0], saved_at: 'yesterday' }] },
    };
    await expectBadRequest(await request(engine.url, routes.ingest, token, invalid));
    expect(delivered).toEqual([]);
    const response = await request(engine.url, routes.ingest, token, valid);
    expect(response.ok).toBe(true);
    expect(delivered).toEqual([valid]);
  }, {
    dependencies: (deps) => ({
      ...deps,
      ingest: {
        async ingest(batch) {
          delivered.push(batch);
          return { accepted: 1, created: 1, updated: 0, rejected: 0 };
        },
      },
    }),
  });
});

test('must-hold: concurrent acknowledged policy patches both persist', async () => {
  await withEngine(async (engine, dir) => {
    const token = (await engine.tokens.issue(plugin)).token;
    const prompt = 'Keep synthetic records secure';
    const patch = (operation: ManageOperation) => request(engine.url, routes.manage, token, {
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
  await withEngine(async (engine) => {
    const token = (await engine.tokens.issue(plugin)).token;
    const response = await request(engine.url, routes.verbList, token, {
      turn: owner,
      input: { kind: 'count' },
    } satisfies VerbListRequest);
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({
      status: 'done', kind: 'count', total_matching: 0, exact_count: 0, next_cursor: null,
    });
  }, {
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
  });
});

test('must-hold: anonymous health reports only engine availability', async () => {
  await withEngine(async (engine) => {
    const response = await request(engine.url, routes.health);
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ status: 'ok' });
  });
});

test('must-hold: token registration fixes caller identity and approval channel', async () => {
  const observed: CallerContext[] = [];
  await withEngine(async (engine) => {
    const ordinary = await engine.tokens.issue(plugin);
    const secure = await engine.tokens.issue({
      surface: 'openclaw', label: 'Secure fixture', is_secure_model_agent: true,
    });
    const cli = await engine.tokens.issue({ surface: 'cli', label: 'CLI fixture' });
    const payload = { input: { kind: 'items' }, turn: owner } satisfies VerbListRequest;
    for (const { token } of [ordinary, secure, cli]) {
      const response = await request(engine.url, routes.verbList, token, payload);
      expect(response.ok).toBe(true);
    }
    expect(observed.map((caller) => [
      caller.surface, caller.surface_token_id, caller.is_secure_model_agent, caller.sender_is_owner,
    ])).toEqual([
      ['openclaw', ordinary.record.id, false, true],
      ['openclaw', secure.record.id, true, true],
      ['cli', cli.record.id, false, false],
    ]);
    await expectBadRequest(await request(engine.url, routes.verbList, ordinary.token, {
      ...payload,
      turn: { ...owner, surface_token_id: secure.record.id, is_secure_model_agent: true },
    }));
    const decide = routes.approvalDecide.replace(':approval_id', 'synthetic-approval');
    const response = await request(engine.url, decide, ordinary.token, {
      decision: 'approve', channel: 'dashboard_touch',
    } satisfies DecideApprovalRequest);
    const error = await responseJson<ApiErrorResponse>(response);
    expect(error.error?.code).toBe('forbidden');
  }, {
    dependencies: (deps) => ({
      ...deps,
      gate: {
        ...deps.gate,
        async list(verbs, caller, input) {
          observed.push(caller);
          return verbs.list(createPrivateReadScope(caller.surface_token_id), input);
        },
      },
    }),
  });
});
