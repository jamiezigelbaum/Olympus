import type { ApprovalPromptRef, ReadInput, TurnFacts } from '@olympus/memory-core';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { afterEach, beforeEach, expect, test } from '../../../../testkit.ts';
import { ENGINE_V1_ROUTES } from '../../src/engine/api-types.ts';
import { createOpenClawClient, createOpenClawPlugin } from '../../src/surfaces/openclaw/index.ts';
import { APPROVAL_CHECK_PATH, type FakeEngineHandle, startFakeEngine } from './fake-engine.ts';
import {
  createCodexRuntimeHost,
  HOOK_CTX_WITHOUT_PROVENANCE,
  OWNER_DM_CTX,
} from './openclaw-test-host.ts';

const tool = 'olympus_read';
const bearerToken = 'fixture-token';
const first = { item_ids: ['first-item'] };
const second = { item_ids: ['second-item'] };
const ownerResolution = {
  senderIsOwner: true,
  approverId: 'owner-tg-1',
  approvers: ['owner-tg-1'],
};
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

beforeEach(async () => {
  engine = await startFakeEngine({ expectedBearer: bearerToken, askMeFirst: true });
  host = createCodexRuntimeHost();
  createOpenClawPlugin({ baseUrl: engine.baseUrl, bearerToken }).register(host.api);
  await host.startServices();
  host.prepareTurnTools(OWNER_DM_CTX);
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

test('must-hold: fake engine check returns only a pending approval for an owner read', async () => {
  const request = { verb: 'read', input: first, turn };
  const headers = { authorization: `Bearer ${bearerToken}`, 'content-type': 'application/json' };
  const response = await fetch(engine.baseUrl + APPROVAL_CHECK_PATH, {
    method: 'POST',
    headers,
    body: JSON.stringify(request),
  });
  expect(response.ok).toBe(true);
  const body = (await response.json()) as { approval_required: ApprovalPromptRef };
  expect(Object.keys(body)).toEqual(['approval_required']);
  expect(engine.approvals.get(body.approval_required.approval_id)?.status).toBe('pending');

  const nonOwner = await fetch(engine.baseUrl + APPROVAL_CHECK_PATH, {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...request, turn: { ...turn, sender_is_owner: false } }),
  });
  expect(nonOwner.ok).toBe(true);
  expect(await nonOwner.json()).toEqual({});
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
  for (const [earlier, later] of [
    [
      { input: first, id: 'a-forward' },
      { input: second, id: 'b-forward' },
    ],
    [
      { input: second, id: 'b-reverse' },
      { input: first, id: 'a-reverse' },
    ],
  ] as const) {
    const readsBeforeHook = readRequests().length;
    const earlyCard = await cardFor(earlier.input, earlier.id);
    const lateCard = await cardFor(later.input, later.id);
    expect(readRequests()).toHaveLength(readsBeforeHook);
    expect(earlyCard.description).toContain(earlier.input.item_ids[0]);
    expect(lateCard.description).toContain(later.input.item_ids[0]);
    expect(earlyCard.allowedDecisions).toEqual(['allow-once', 'deny']);
    expect(earlyCard.timeoutMs).toBe(DEFAULT_LIMITS.OPENCLAW_APPROVAL_CARD_WAIT_MS);

    // The host can execute as soon as the callback is invoked.
    const earlyDecision = earlyCard.onResolution('allow-once', ownerResolution);
    const earlyRead = await host.executeTool(tool, earlier.input, OWNER_DM_CTX, earlier.id);
    await earlyDecision;
    expect(earlyRead.content[0]?.text).toContain(
      `Synthetic verbatim text for ${earlier.input.item_ids[0]}`,
    );
    expect(
      [...engine.approvals.values()].filter((approval) => approval.status === 'pending'),
    ).toHaveLength(1);
    expect(readRequests()).toHaveLength(readsBeforeHook + 1);
    const lateDecision = lateCard.onResolution('allow-once', ownerResolution);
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
  await card.onResolution('allow-once', ownerResolution);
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
  await card.onResolution('allow-once', ownerResolution);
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
  await card.onResolution('allow-once', ownerResolution);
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

test('must-hold: allow without host owner facts leaves the decision to the engine', async () => {
  await host.executeTool(tool, first, OWNER_DM_CTX, 'refused-before-card');
  const readCount = readRequests().length;
  const card = await cardFor(first, 'decision-only');
  await card.onResolution('allow-once');
  const result = await host.executeTool(tool, first, OWNER_DM_CTX, 'decision-only');
  expect(decisions()).toHaveLength(0);
  expect(readRequests()).toHaveLength(readCount + 1);
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toMatch(/\/approve\//);
  expect(result.content[0]?.text).not.toContain('Synthetic verbatim text');
  expect([...engine.approvals.values()].map((approval) => approval.status)).toEqual(['pending']);
});

test('must-hold: owner deny reaches the engine by approval id', async () => {
  await host.executeTool(tool, first, OWNER_DM_CTX, 'refused-before-deny');
  const readCount = readRequests().length;
  const card = await cardFor(first, 'denied-call');
  await card.onResolution('deny', ownerResolution);
  const approval = [...engine.approvals.values()][0];
  expect(approval?.status).toBe('denied');
  expect(decisions().map(({ path, body }) => ({ path, body }))).toEqual([
    {
      path: `/v1/approvals/${approval?.approval_id}/decide`,
      body: { decision: 'deny', channel: 'openclaw' },
    },
  ]);
  expect(readRequests()).toHaveLength(readCount);
});

test('must-hold: timeout and cancellation keep engine approval pending', async () => {
  await host.executeTool(tool, first, OWNER_DM_CTX, 'refused-before-timeout');
  const readCount = readRequests().length;
  for (const resolution of ['timeout', 'cancelled'] as const) {
    const card = await cardFor(first, resolution);
    await card.onResolution(resolution);
    expect(decisions()).toHaveLength(0);
    expect(readRequests()).toHaveLength(readCount);
    expect([...engine.approvals.values()].map((approval) => approval.status)).toEqual(['pending']);
  }
});

test('must-hold: no host tool-call id means no approval card', async () => {
  // The pending record exists even though this hook invocation has no id.
  await host.executeTool(tool, first, OWNER_DM_CTX, 'prior-read');
  const result = await host.runBeforeToolCall(tool, first, OWNER_DM_CTX);
  expect(result?.requireApproval).toBeUndefined();
  expect(decisions()).toHaveLength(0);
});
