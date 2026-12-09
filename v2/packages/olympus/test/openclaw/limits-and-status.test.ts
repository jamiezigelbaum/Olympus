// Class doors: exported OpenClaw client and registered tool factories, hooks and manage.
import { DEFAULT_LIMITS, mergeLimitsOverrides } from '@olympus/memory-core';
import { expect, test } from '../../../../testkit.ts';
import { ENGINE_V1_ROUTES, type ManageRequest } from '../../src/engine/api-types.ts';
import { createOpenClawClient, createOpenClawPlugin } from '../../src/surfaces/openclaw/index.ts';
import { startFakeEngine } from './fake-engine.ts';
import { createCodexRuntimeHost, OWNER_DM_CTX, OWNER_DM_HOOK } from './openclaw-test-host.ts';

const limitOverrides = {
  LIST_MAX_LIMIT: DEFAULT_LIMITS.LIST_MAX_LIMIT + 1,
  OPENCLAW_APPROVAL_CARD_WAIT_MS: DEFAULT_LIMITS.OPENCLAW_APPROVAL_CARD_WAIT_MS + 1,
};

test('must-hold: the OpenClaw client gets limits without a turn', async () => {
  const engine = await startFakeEngine({ limitOverrides });
  try {
    const client = createOpenClawClient({ baseUrl: engine.baseUrl, limits: DEFAULT_LIMITS });
    expect(typeof client.limits).toBe('function');
    const result = await client.limits();
    expect(result.limits).toEqual(mergeLimitsOverrides(limitOverrides).entries);
    expect(engine.requests).toEqual([
      {
        method: 'GET',
        path: ENGINE_V1_ROUTES.limits,
        authorization: undefined,
        body: undefined,
      },
    ]);
  } finally {
    await engine.close();
  }
});

test('must-hold: OpenClaw builds tools and approval cards from the limits route', async () => {
  const engine = await startFakeEngine({ limitOverrides, askMeFirst: true });
  try {
    const host = createCodexRuntimeHost();
    createOpenClawPlugin({ baseUrl: engine.baseUrl }).register(host.api);
    await host.startServices();
    const list = host.prepareTurnTools(OWNER_DM_CTX).get('olympus_list');
    expect(JSON.stringify(list?.parameters)).toContain(String(limitOverrides.LIST_MAX_LIMIT));
    const hook = await host.runBeforeToolCall(
      'olympus_read',
      { item_ids: ['fixture-document'] },
      OWNER_DM_HOOK,
      'fixture-tool-call',
    );
    expect(hook?.requireApproval?.timeoutMs).toBe(limitOverrides.OPENCLAW_APPROVAL_CARD_WAIT_MS);
    expect(
      engine.requests.filter(({ method }) => method === 'GET').map(({ path }) => path),
    ).toEqual([ENGINE_V1_ROUTES.limits]);
  } finally {
    await engine.close();
  }
});

test('must-hold: OpenClaw asks for owner status through manage with the host turn', async () => {
  const operation = { action: 'status' } as const;
  const engine = await startFakeEngine();
  try {
    const host = createCodexRuntimeHost();
    createOpenClawPlugin({ baseUrl: engine.baseUrl }).register(host.api);
    await host.startServices();
    const result = await host.executeTool('olympus_manage', operation, OWNER_DM_CTX);
    expect(result.isError).toBeUndefined();
    const requests = engine.requests.filter(({ path }) => path === ENGINE_V1_ROUTES.manage);
    expect(requests.map(({ method }) => method)).toEqual(['POST']);
    const body = requests[0]?.body as ManageRequest;
    expect(body.operation).toEqual(operation);
    expect(body.turn.session_kind).toBe('owner_dm');
    expect(body.turn.sender_is_owner).toBe(true);
    expect(body.turn.session_id).toBe(OWNER_DM_CTX.sessionId);
    expect(body.turn.turn_id).toBe(OWNER_DM_CTX.runId);
  } finally {
    await engine.close();
  }
});
