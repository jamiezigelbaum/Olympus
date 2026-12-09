import { createHash } from 'node:crypto';
import type { TurnFacts } from '@olympus/memory-core';
import { expect, test } from '../../../../testkit.ts';
import {
  type ApprovalCheckRequest,
  ENGINE_V1_ROUTES,
  type VerbReadRequest,
} from '../../src/engine/api-types.ts';
import openClawPlugin, { type OpenClawCronService } from '../../src/surfaces/openclaw/index.ts';
import { startFakeEngine } from './fake-engine.ts';
import {
  createCodexRuntimeHost,
  CRON_CTX,
  CRON_HOOK,
  GROUP_CTX,
  GROUP_HOOK,
  HEARTBEAT_IN_MAIN_CTX,
  HEARTBEAT_IN_MAIN_HOOK,
  type OpenClawPluginToolContext,
  OWNER_DM_CTX,
  OWNER_DM_HOOK,
  type PluginHookToolContext,
  SUBAGENT_CTX,
  SUBAGENT_HOOK,
} from './openclaw-test-host.ts';

async function readTurn(
  context?: OpenClawPluginToolContext,
  list: OpenClawCronService['list'] = () => [],
) {
  const engine = await startFakeEngine();
  try {
    const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
    openClawPlugin.register(host.api);
    await host.startServices({ getCron: () => ({ list }) });
    await host.executeTool('olympus_read', { item_ids: ['fixture-item'] }, context);
    const reads = engine.requests.filter(({ path }) => path === ENGINE_V1_ROUTES.verbRead);
    expect(reads).toHaveLength(1);
    return (reads[0]?.body as VerbReadRequest).turn;
  } finally {
    await engine.close();
  }
}

test('must-hold: heartbeat in the main session is a scheduled job', async () => {
  const jobId = 'job-heartbeat-1';
  const message = 'Check status quietly';
  const turn = await readTurn(HEARTBEAT_IN_MAIN_CTX, () => [{ id: jobId, payload: { message } }]);
  expect(turn).toEqual({
    session_id: HEARTBEAT_IN_MAIN_CTX.sessionId,
    turn_id: HEARTBEAT_IN_MAIN_CTX.runId,
    session_kind: 'cron',
    sender_is_owner: false,
    supports_direct_send: false,
    approval_channel: 'openclaw_card',
    scheduled_job: {
      job_id: jobId,
      instructions_hash: createHash('sha256').update(message).digest('hex'),
    },
  });
});

test('must-hold: read without host context sends no owner or direct-send authority', async () => {
  const turn = await readTurn();
  expect(turn.sender_is_owner).toBe(false);
  expect(turn.supports_direct_send).toBe(false);
});

test('must-hold: cron instructions hash preserves stored whitespace', async () => {
  const jobId = 'job-daily-digest';
  for (const message of ['  Synthetic job instructions\n', ' \t\n']) {
    const turn = await readTurn(CRON_CTX, () => [{ id: jobId, payload: { message } }]);
    expect(turn.session_kind).toBe('cron');
    expect(turn.sender_is_owner).toBe(false);
    expect(turn.scheduled_job).toEqual({
      job_id: jobId,
      instructions_hash: createHash('sha256').update(message).digest('hex'),
    });
  }
});

test('must-hold: a failed cron lookup sends a null scheduled job', async () => {
  const unavailable = await readTurn(CRON_CTX, async () => {
    throw new Error('Synthetic cron lookup failure');
  });
  const missingMessage = await readTurn(CRON_CTX, () => [
    { id: CRON_CTX.inputProvenance?.jobId, payload: { kind: 'agentTurn' } },
  ]);
  expect([unavailable.scheduled_job, missingMessage.scheduled_job]).toEqual([null, null]);
});

const toolName = 'olympus_read';
const input = { item_ids: ['fixture-item'] };

async function withRegisteredRead(
  run: (doors: {
    check(ctx: PluginHookToolContext): Promise<{ turn: TurnFacts; card: boolean }>;
    read(ctx: OpenClawPluginToolContext): Promise<TurnFacts>;
  }) => Promise<void>,
) {
  const engine = await startFakeEngine({ askMeFirst: true });
  try {
    const host = createCodexRuntimeHost({ pluginConfig: { baseUrl: engine.baseUrl } });
    openClawPlugin.register(host.api);
    await host.startServices();
    await run({
      async check(ctx) {
        const hook = await host.runBeforeToolCall(toolName, input, ctx, 'checked-read');
        const request = engine.requests.at(-1);
        expect(request?.path).toBe(ENGINE_V1_ROUTES.approvalCheck);
        return {
          turn: (request?.body as ApprovalCheckRequest).turn,
          card: hook?.requireApproval !== undefined,
        };
      },
      async read(ctx) {
        await host.executeTool(toolName, input, ctx, 'executed-read');
        const request = engine.requests.at(-1);
        expect(request?.path).toBe(ENGINE_V1_ROUTES.verbRead);
        return (request?.body as VerbReadRequest).turn;
      },
    });
  } finally {
    await engine.close();
  }
}

test('must-hold: recorded host turns vouch only for the owner direct message', async () => {
  const cases = [
    { name: 'direct message', hook: OWNER_DM_HOOK, tool: OWNER_DM_CTX, owner: true },
    { name: 'group', hook: GROUP_HOOK, tool: GROUP_CTX, owner: false },
    { name: 'subagent', hook: SUBAGENT_HOOK, tool: SUBAGENT_CTX, owner: false },
    { name: 'heartbeat', hook: HEARTBEAT_IN_MAIN_HOOK, tool: HEARTBEAT_IN_MAIN_CTX, owner: false },
    { name: 'cron', hook: CRON_HOOK, tool: CRON_CTX, owner: false },
  ];
  await withRegisteredRead(async ({ check, read }) => {
    const actual = [];
    for (const { name, hook, tool } of cases) {
      const checked = await check(hook);
      const turn = await read(tool);
      actual.push({
        name,
        hookOwner: checked.turn.sender_is_owner,
        toolOwner: turn.sender_is_owner,
        card: checked.card,
        hookTurn: checked.turn.turn_id,
        toolTurn: turn.turn_id,
        hookJob: checked.turn.scheduled_job,
      });
    }
    expect(actual).toEqual(
      cases.map(({ name, hook, tool, owner }) => ({
        name,
        hookOwner: owner,
        toolOwner: owner,
        card: owner,
        hookTurn: hook.runId,
        toolTurn: tool.runId,
        hookJob: null,
      })),
    );
  });
});

test('must-hold: missing facts change only their own door', async () => {
  const { requester, ...hookWithoutRequester } = OWNER_DM_HOOK;
  const { trigger: _trigger, ...hookWithoutTrigger } = OWNER_DM_HOOK;
  const { sessionKey: _hookKey, ...hookWithoutKey } = OWNER_DM_HOOK;
  const { senderIsOwner: _owner, ...toolWithoutOwner } = OWNER_DM_CTX;
  const { sessionKey: _toolKey, ...toolWithoutKey } = OWNER_DM_CTX;
  const hookCases = {
    requester: hookWithoutRequester,
    ownerFlag: { ...OWNER_DM_HOOK, requester: { senderId: requester.senderId } },
    senderId: { ...OWNER_DM_HOOK, requester: { senderIsOwner: requester.senderIsOwner } },
    trigger: hookWithoutTrigger,
    sessionKey: hookWithoutKey,
  };
  const toolCases = {
    ownerFlag: toolWithoutOwner,
    sessionKey: toolWithoutKey,
  };
  await withRegisteredRead(async ({ check, read }) => {
    const actual = [];
    const expected = [];
    for (const [field, hook] of Object.entries(hookCases)) {
      const checked = await check(hook);
      const turn = await read(OWNER_DM_CTX);
      actual.push({
        field,
        hookOwner: checked.turn.sender_is_owner,
        toolOwner: turn.sender_is_owner,
      });
      expected.push({ field, hookOwner: false, toolOwner: true });
    }
    for (const [field, tool] of Object.entries(toolCases)) {
      const turn = await read(tool);
      const checked = await check(OWNER_DM_HOOK);
      actual.push({
        field,
        hookOwner: checked.turn.sender_is_owner,
        toolOwner: turn.sender_is_owner,
      });
      expected.push({ field, hookOwner: true, toolOwner: false });
    }
    expect(actual).toEqual(expected);
  });
});

test('must-hold: host-generated run marks remove tool owner authority', async () => {
  type Provenance = NonNullable<OpenClawPluginToolContext['inputProvenance']>;
  const cases: { name: string; fields: Partial<OpenClawPluginToolContext>; owner: boolean }[] = [
    { name: 'no provenance', fields: {}, owner: true },
    {
      name: 'external user',
      fields: { inputProvenance: { kind: 'external_user' } },
      owner: true,
    },
    {
      name: 'internal system',
      fields: { inputProvenance: { kind: 'internal_system' } },
      owner: false,
    },
    {
      name: 'inter-session',
      fields: { inputProvenance: { kind: 'inter_session' } },
      owner: false,
    },
    {
      name: 'unknown provenance',
      fields: { inputProvenance: { kind: 'future_kind' as Provenance['kind'] } },
      owner: false,
    },
    {
      name: 'memory flush',
      fields: { memoryFlush: { flushId: 'fixture-flush' } },
      owner: false,
    },
    {
      name: 'background run',
      fields: { backgroundRun: { sourceSessionKey: 'agent:fixture:main' } },
      owner: false,
    },
  ];
  await withRegisteredRead(async ({ read }) => {
    const actual = [];
    for (const { name, fields } of cases) {
      const turn = await read({ ...OWNER_DM_CTX, ...fields });
      actual.push({ name, owner: turn.sender_is_owner, directSend: turn.supports_direct_send });
    }
    expect(actual).toEqual(cases.map(({ name, owner }) => ({ name, owner, directSend: owner })));
  });
});

test('must-hold: a later hook borrows no earlier tool context', async () => {
  await withRegisteredRead(async ({ check, read }) => {
    // Explicit user provenance is valid too and lets the earlier tool vouch on the baseline.
    const earlier = await read({ ...OWNER_DM_CTX, inputProvenance: { kind: 'external_user' } });
    expect(earlier.sender_is_owner).toBe(true);
    const later = await check({
      toolName,
      sessionId: OWNER_DM_HOOK.sessionId,
      sessionKey: OWNER_DM_HOOK.sessionKey,
      trigger: 'user',
    });
    expect({
      card: later.card,
      owner: later.turn.sender_is_owner,
      run: later.turn.turn_id,
    }).toEqual({
      card: false,
      owner: false,
      run: undefined,
    });
  });
});
