import type { ApprovalPromptRef, ReadInput, TurnFacts } from '@olympus/memory-core';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { afterEach, beforeEach, expect, test } from '../../../../testkit.ts';
import { ENGINE_V1_ROUTES, type ApprovalCheckResponse } from '../../src/engine/api-types.ts';
import { createOpenClawClient, createOpenClawPlugin } from '../../src/surfaces/openclaw/index.ts';
import {
  APPROVAL_CHECK_PATH,
  type FakeEngineHandle,
  type FakeEngineOptions,
  NON_OWNER_READ_REFUSAL,
  startFakeEngine,
} from './fake-engine.ts';
import {
  createCodexRuntimeHost,
  GROUP_CTX,
  HOOK_CTX_WITHOUT_PROVENANCE,
  OTHER_SENDER_DM_CTX,
  OWNER_DM_CTX,
} from './openclaw-test-host.ts';

const tool = 'olympus_read';
const bearerToken = 'fixture-token';
const first = { item_ids: ['first-item'] };
const second = { item_ids: ['second-item'] };
const turn: TurnFacts = {
  session_id: OWNER_DM_CTX.sessionId!,
  turn_id: OWNER_DM_CTX.turnId,
  session_kind: 'owner_dm',
  sender_is_owner: true,
  supports_direct_send: true,
  approval_channel: 'openclaw_card',
};

let engine: FakeEngineHandle;
let host: ReturnType<typeof createCodexRuntimeHost>;

function registerHost(openClawConfig?: unknown) {
  const runtime = createCodexRuntimeHost({ openClawConfig });
  createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken }).register(runtime.api);
  runtime.prepareTurnTools(OWNER_DM_CTX);
  return runtime;
}

async function startEngine(options: FakeEngineOptions = {}) {
  engine = await startFakeEngine({ expectedBearer: bearerToken, askMeFirst: true, ...options });
}

beforeEach(async () => {
  await startEngine();
  host = registerHost();
  await host.startServices();
});

afterEach(async () => {
  await engine.close();
});

function readRequests() {
  return engine.requests.filter((request) => request.path === ENGINE_V1_ROUTES.verbRead);
}

function decisions() {
  return engine.requests.filter((request) => request.path.endsWith('/decide'));
}

async function cardFor(input: ReadInput, toolCallId: string) {
  const result = await host.runBeforeToolCall(tool, input, HOOK_CTX_WITHOUT_PROVENANCE, toolCallId);
  const card = result?.requireApproval;
  if (!card?.onResolution) throw new Error('Expected an engine-backed approval card before read');
  return { ...card, onResolution: card.onResolution };
}

async function checkRead(input: ReadInput, facts = turn): Promise<ApprovalCheckResponse> {
  const response = await fetch(engine.baseUrl + APPROVAL_CHECK_PATH, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ verb: 'read', input, turn: facts }),
  });
  expect(response.ok).toBe(true);
  return (await response.json()) as ApprovalCheckResponse;
}

test('must-hold: fake engine check returns only a pending approval for an owner read', async () => {
  const body = await checkRead(first);
  expect(Object.keys(body)).toEqual(['approval_required']);
  expect(engine.approvals.get(body.approval_required?.approval_id ?? '')?.status).toBe('pending');
  expect(await checkRead(first, { ...turn, sender_is_owner: false })).toEqual({});
  expect(await checkRead(first, { ...turn, session_kind: 'group' })).toEqual({});
  expect(engine.approvals.size).toBe(1);
  expect(readRequests()).toHaveLength(0);
});

test('must-hold: SurfaceClient checks approval over HTTP before reading', async () => {
  const client = createOpenClawClient({
    baseUrl: engine.baseUrl,
    bearerToken,
    limits: DEFAULT_LIMITS,
  });
  // Amendment 13 adds this method to SurfaceClient.
  const surface: typeof client & {
    checkApproval?(
      check: { verb: 'read'; input: ReadInput },
      facts: TurnFacts,
    ): Promise<ApprovalPromptRef | null>;
  } = client;
  if (!surface.checkApproval) throw new Error('SurfaceClient.checkApproval is missing');
  const approval = await surface.checkApproval({ verb: 'read', input: first }, turn);
  expect(approval?.summary).toContain(first.item_ids[0]);
  expect(engine.requests.at(-1)).toEqual({
    method: 'POST',
    path: APPROVAL_CHECK_PATH,
    authorization: `Bearer ${bearerToken}`,
    body: { verb: 'read', input: first, turn },
  });
  const same = await surface.checkApproval(
    { verb: 'read', input: { ...first, call_id: 'continuation' } },
    turn,
  );
  expect(same?.approval_id).toBe(approval?.approval_id);
  expect(readRequests()).toHaveLength(0);
  expect(decisions()).toHaveLength(0);
});

test('must-hold: each pending read has its own card in either resolution order', async () => {
  for (const reverse of [false, true]) {
    const readsBeforeHook = readRequests().length;
    const a = {
      input: first,
      id: `first-${reverse}`,
      card: await cardFor(first, `first-${reverse}`),
    };
    const b = {
      input: second,
      id: `second-${reverse}`,
      card: await cardFor(second, `second-${reverse}`),
    };
    expect(readRequests()).toHaveLength(readsBeforeHook);
    expect(a.card.description).toContain(first.item_ids[0]);
    expect(b.card.description).toContain(second.item_ids[0]);
    expect(a.card.timeoutMs).toBe(DEFAULT_LIMITS.OPENCLAW_APPROVAL_CARD_WAIT_MS);
    const [earlier, later] = reverse ? [b, a] : [a, b];

    // The host can execute as soon as the callback is invoked.
    const earlyDecision = earlier.card.onResolution('allow-once');
    const earlyRead = await host.executeTool(tool, earlier.input, OWNER_DM_CTX, earlier.id);
    await earlyDecision;
    expect(earlyRead.content[0]?.text).toContain(
      `Synthetic verbatim text for ${earlier.input.item_ids[0]}`,
    );
    expect(
      [...engine.approvals.values()].filter((approval) => approval.status === 'pending'),
    ).toHaveLength(1);
    expect(readRequests()).toHaveLength(readsBeforeHook + 1);
    const lateDecision = later.card.onResolution('allow-once');
    const lateRead = await host.executeTool(tool, later.input, OWNER_DM_CTX, later.id);
    await lateDecision;
    expect(lateRead.content[0]?.text).toContain(
      `Synthetic verbatim text for ${later.input.item_ids[0]}`,
    );
    expect(
      [...engine.approvals.values()].filter((approval) => approval.status === 'pending'),
    ).toHaveLength(0);
  }
  expect(engine.requests.some((request) => request.path === ENGINE_V1_ROUTES.approvals)).toBe(
    false,
  );
});

test('must-hold: a second session cannot spend the first session approval', async () => {
  const card = await cardFor(first, 'first-session-call');
  await card.onResolution('allow-once');
  const otherSession = {
    ...OWNER_DM_CTX,
    sessionId: 'other-owner-session',
    sessionKey: 'agent:other:main',
  };
  const otherRead = await host.executeTool(tool, first, otherSession, 'other-session-call');
  expect(otherRead.isError).toBe(true);
  expect(otherRead.content[0]?.text).not.toContain('Synthetic verbatim text');

  host.prepareTurnTools(otherSession);
  const otherCard = await host.runBeforeToolCall(tool, first, otherSession, 'other-session-retry');
  expect(otherCard?.requireApproval).toBeDefined();
  const originalRead = await host.executeTool(tool, first, OWNER_DM_CTX, 'first-session-call');
  expect(originalRead.content[0]?.text).toContain('Synthetic verbatim text for first-item');
});

test('must-hold: rewritten execution arguments require a different approval', async () => {
  const args = { ...first, order: 'newest_first' } as const;
  const rewritten = { ...first, order: 'oldest_first' } as const;
  const card = await cardFor(args, 'rewritten-call');
  await card.onResolution('allow-once');
  const result = await host.executeTool(tool, rewritten, OWNER_DM_CTX, 'rewritten-call');
  const checked = engine.requests.find((request) => request.path === APPROVAL_CHECK_PATH);
  const checkedBody = checked?.body as { turn: TurnFacts };
  expect(readRequests().at(-1)?.body).toEqual({ input: rewritten, turn: checkedBody.turn });
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).not.toContain('Synthetic verbatim text');
  const approvals = [...engine.approvals.values()];
  expect(approvals).toHaveLength(2);
  expect(approvals[0]?.request_hash).not.toBe(approvals[1]?.request_hash);
});

test('must-hold: identical reads can spend an approval only once', async () => {
  const card = await cardFor(first, 'approved-call');
  await card.onResolution('allow-once');
  const allowed = await host.executeTool(tool, first, OWNER_DM_CTX, 'approved-call');
  expect(allowed.content[0]?.text).toContain('Synthetic verbatim text for first-item');
  const repeated = await host.executeTool(tool, first, OWNER_DM_CTX, 'repeated-call');
  expect(repeated.isError).toBe(true);
  expect(repeated.content[0]?.text).not.toContain('Synthetic verbatim text');
  expect(decisions()).toHaveLength(1);
  expect([...engine.approvals.values()].map((approval) => approval.status)).toEqual([
    'approved',
    'pending',
  ]);
});

test('must-hold: other sender and group get only the engine refusal', async () => {
  const turns = [
    { ctx: OTHER_SENDER_DM_CTX, kind: 'owner_dm' },
    { ctx: GROUP_CTX, kind: 'group' },
  ] as const;
  for (const { ctx, kind } of turns) {
    const toolCallId = ctx.sessionId + '-read';
    host.prepareTurnTools(ctx);
    const hook = await host.runBeforeToolCall(tool, first, ctx, toolCallId);
    expect(hook?.requireApproval).toBeUndefined();
    const check = engine.requests.at(-1);
    expect(check?.path).toBe(APPROVAL_CHECK_PATH);

    const result = await host.executeTool(tool, first, ctx, toolCallId);
    const read = readRequests().at(-1);
    const body = read?.body as { turn: TurnFacts };
    expect(check?.body).toEqual({ verb: 'read', ...body });
    expect(body.turn.sender_is_owner).toBe(false);
    expect(body.turn.session_kind).toBe(kind);
    expect(result.details).toEqual(NON_OWNER_READ_REFUSAL);
  }
  expect(engine.approvals.size).toBe(0);
  expect(decisions()).toHaveLength(0);
});

test('must-hold: resolution for a call without a card sends no decision', async () => {
  await checkRead(first);
  engine.setAskMeFirst(false);
  const toolCallId = 'no-card-call';
  const hook = await host.runBeforeToolCall(tool, first, OWNER_DM_CTX, toolCallId);
  await hook?.requireApproval?.onResolution?.('allow-once');
  expect(hook?.requireApproval).toBeUndefined();
  expect(engine.requests.at(-1)?.path).toBe(APPROVAL_CHECK_PATH);
  expect(decisions()).toHaveLength(0);
  expect([...engine.approvals.values()].map((record) => record.status)).toEqual(['pending']);
});

test('must-hold: card offers allow once and deny only', async () => {
  await checkRead(first);
  const card = await cardFor(first, 'allowed-decisions-call');
  expect(card.allowedDecisions).toEqual(['allow-once', 'deny']);
});

test('must-hold: OpenClaw allow is recorded only for a token registered for that channel', async () => {
  for (const registered of [true, false]) {
    if (!registered) {
      await engine.close();
      await startEngine({ approvalChannels: [] });
      host = registerHost();
      await host.startServices();
    }
    const { approval_required: approval } = await checkRead(first);
    const toolCallId = `channel-call-${registered}`;
    const card = await cardFor(first, toolCallId);
    const resolution = Promise.resolve(card.onResolution('allow-once')).catch(() => undefined);
    const result = await host.executeTool(tool, first, OWNER_DM_CTX, toolCallId);
    await resolution;
    expect(decisions().map(({ path, body }) => ({ path, body }))).toEqual([
      {
        path: `/v1/approvals/${approval?.approval_id}/decide`,
        body: { decision: 'approve', channel: 'openclaw' },
      },
    ]);
    const stored = engine.approvals.get(approval?.approval_id ?? '');
    expect(stored?.status).toBe(registered ? 'approved' : 'pending');
    expect(stored?.decided_by).toBe(registered ? 'openclaw' : undefined);
    expect(readRequests()).toHaveLength(1);
    if (registered) {
      expect(result.content[0]?.text).toContain('Synthetic verbatim text for first-item');
    } else {
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(approval?.approval_url);
    }
  }
});

test('must-hold: approval flow leaves the host approver configuration to OpenClaw', async () => {
  const consulted: PropertyKey[] = [];
  const commands = new Proxy(
    { ownerAllowFrom: ['synthetic-gateway-approver'] },
    {
      get(target, key, receiver) {
        if (key === 'ownerAllowFrom') consulted.push(key);
        return Reflect.get(target, key, receiver);
      },
    },
  );
  const config = new Proxy(
    { commands, approvals: {} },
    {
      get(target, key, receiver) {
        if (key === 'approvals') consulted.push(key);
        return Reflect.get(target, key, receiver);
      },
    },
  );
  host = registerHost(config);
  await host.startServices();

  await checkRead(first);
  const card = await cardFor(first, 'host-config-call');
  await card.onResolution('allow-once');
  expect(consulted).toEqual([]);
});

test('must-hold: owner deny reaches the engine by approval id', async () => {
  await checkRead(first);
  const card = await cardFor(first, 'denied-call');
  await card.onResolution('deny');
  const approval = [...engine.approvals.values()][0];
  expect(approval?.status).toBe('denied');
  expect(approval?.decided_by).toBe('openclaw');
  expect(decisions().map(({ path, body }) => ({ path, body }))).toEqual([
    {
      path: `/v1/approvals/${approval?.approval_id}/decide`,
      body: { decision: 'deny', channel: 'openclaw' },
    },
  ]);
  expect(readRequests()).toHaveLength(0);
});

test('must-hold: timeout, cancellation and unsupported decisions keep approval pending', async () => {
  await checkRead(first);
  for (const resolution of ['timeout', 'cancelled', 'allow-always'] as const) {
    const card = await cardFor(first, resolution);
    await card.onResolution(resolution);
    expect(decisions()).toHaveLength(0);
    expect(readRequests()).toHaveLength(0);
    expect([...engine.approvals.values()].map((approval) => approval.status)).toEqual(['pending']);
  }
});

test('must-hold: no host tool-call id means no approval card', async () => {
  // The pending record exists even though this hook invocation has no id.
  await checkRead(first);
  const result = await host.runBeforeToolCall(tool, first, OWNER_DM_CTX);
  expect(result?.requireApproval).toBeUndefined();
  expect(decisions()).toHaveLength(0);
});
