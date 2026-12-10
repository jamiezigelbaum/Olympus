// Route tests against api-types.ts, SurfaceClient conformance over HTTP, token isolation,
// call_id async wait, and freeze-review C & F enforcement.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  makeTempDir,
  test,
  withTempDir,
} from '../../../testkit.ts';
import { DEFAULT_LIMITS, type SurfaceClient, type TurnFacts } from '@olympus/memory-core';
import { runSurfaceClientConformance } from '@olympus/memory-core/conformance/surface-client';
import {
  ENGINE_V1_ROUTES,
  type ApiErrorResponse,
  type HealthResponse,
  type LimitsResponse,
  type ManageResponse,
  type StatusResponse,
} from '../src/engine/api-types.ts';
import {
  createInitialCliToken,
  startEngineDaemon,
  type EngineDaemon,
} from '../src/engine/index.ts';
import {
  allocateTestInstall,
  createFakeEngineHarness,
  createMemoryFolderHolder,
  createSoftAuthenticator,
  createTestWebAuthnVerifier,
  extractSessionCookie,
} from './engine-test-helpers.ts';

function ownerTurn(): TurnFacts {
  return {
    session_id: 'sess-owner-1',
    turn_id: 'turn-1',
    session_kind: 'owner_dm',
    sender_is_owner: true,
    supports_direct_send: true,
    approval_channel: 'openclaw_card',
  };
}

async function postJson(
  url: string,
  path: string,
  body: unknown,
  token?: string,
  cookie?: string,
): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  return fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

async function getJson(
  url: string,
  path: string,
  token?: string,
  cookie?: string,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  return fetch(`${url}${path}`, { method: 'GET', headers });
}

// --- SurfaceClient conformance over the real loopback HTTP API ---
describe('Engine /v1 HTTP API conforms to SurfaceClient', () => {
  let tmp: Awaited<ReturnType<typeof makeTempDir>>;
  let daemon: EngineDaemon;
  let openclawToken: string;

  beforeAll(async () => {
    tmp = await makeTempDir('olympus-l4-conf-');
    const harness = createFakeEngineHarness({ dataDir: tmp.dir });
    daemon = await startEngineDaemon({
      ...(await allocateTestInstall(tmp.dir)),
      holdDataFolder: createMemoryFolderHolder(),
      deps: harness.deps,
    });
    openclawToken = (
      await daemon.tokens.issue({ surface: 'openclaw', label: 'OpenClaw Conformance' })
    ).token;
  });

  afterAll(async () => {
    await daemon.stop();
    await tmp.cleanup();
  });

  runSurfaceClientConformance(
    (): SurfaceClient => ({
      surfaceKind: 'openclaw',
      async health() {
        const res = await getJson(daemon.url, ENGINE_V1_ROUTES.health);
        const data = (await res.json()) as HealthResponse;
        return { reachable: res.ok, engine_version: data.engine_version, status: data.status };
      },
      async limits() {
        const res = await getJson(daemon.url, ENGINE_V1_ROUTES.limits, openclawToken);
        return (await res.json()) as LimitsResponse;
      },
      async list(input, turn) {
        return (await (
          await postJson(daemon.url, ENGINE_V1_ROUTES.verbList, { input, turn }, openclawToken)
        ).json()) as never;
      },
      async read(input, turn) {
        return (await (
          await postJson(daemon.url, ENGINE_V1_ROUTES.verbRead, { input, turn }, openclawToken)
        ).json()) as never;
      },
      async search(input, turn) {
        return (await (
          await postJson(daemon.url, ENGINE_V1_ROUTES.verbSearch, { input, turn }, openclawToken)
        ).json()) as never;
      },
      async answer(input, turn) {
        return (await (
          await postJson(daemon.url, ENGINE_V1_ROUTES.verbAnswer, { input, turn }, openclawToken)
        ).json()) as never;
      },
      async manage(operation, turn, call_id) {
        return (await (
          await postJson(
            daemon.url,
            ENGINE_V1_ROUTES.manage,
            { operation, turn, call_id },
            openclawToken,
          )
        ).json()) as never;
      },
      async decideApproval(input) {
        const res = await postJson(
          daemon.url,
          `/v1/approvals/${input.approval_id}/decide`,
          { decision: input.decision, channel: input.channel },
          openclawToken,
        );
        const data = (await res.json()) as {
          approval: { approval_id: string; status: 'pending' | 'approved' | 'denied' | 'expired' };
        };
        return { approval_id: data.approval.approval_id, status: data.approval.status };
      },
    }),
    'Engine HTTP /v1',
  );
});

describe('Engine routes, token isolation, call_id wait, and limits (Freeze Review C & F)', () => {
  test('401 with no extra details on missing, wrong, or revoked bearer token', async () => {
    await withTempDir('olympus-l4-auth-', async (dir) => {
      const harness = createFakeEngineHarness({ dataDir: dir });
      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        deps: harness.deps,
      });
      try {
        const issued = await daemon.tokens.issue({ surface: 'openclaw', label: 'Plugin' });

        // Anonymous health reports only status; authenticated health reports full details.
        const hAnon = await getJson(daemon.url, ENGINE_V1_ROUTES.health);
        expect(hAnon.status).toBe(200);
        expect(await hAnon.json()).toEqual({ status: 'ok' });

        const hAuth = await getJson(daemon.url, ENGINE_V1_ROUTES.health, issued.token);
        expect(hAuth.status).toBe(200);
        expect(((await hAuth.json()) as HealthResponse).ready_for_reads).toBe(true);

        // Missing token -> 401
        const r1 = await getJson(daemon.url, ENGINE_V1_ROUTES.status);
        expect(r1.status).toBe(401);
        expect(((await r1.json()) as ApiErrorResponse).error.code).toBe('unauthorized');

        // Wrong token -> 401
        const r2 = await getJson(daemon.url, ENGINE_V1_ROUTES.status, 'oly_wrong_token');
        expect(r2.status).toBe(401);

        // Revoked token -> 401
        await daemon.tokens.revoke(issued.record.id);
        const r3 = await getJson(daemon.url, ENGINE_V1_ROUTES.status, issued.token);
        expect(r3.status).toBe(401);
      } finally {
        await daemon.stop();
      }
    });
  });

  test('token isolation: Argus vs plugin, CLI cannot vouch owner, request body cannot smuggle CallerContext or channel', async () => {
    await withTempDir('olympus-l4-iso-', async (dir) => {
      const harness = createFakeEngineHarness({ dataDir: dir });
      harness.approvals.set('apr-1', {
        approval_id: 'apr-1',
        kind: 'send_secure',
        status: 'pending',
        request_hash: 'hash-1',
        caller_label: 'Plugin',
        summary: 'Read secure item',
        metadata: {},
        created_at: Date.now(),
        expires_at: Date.now() + 60_000,
        decided_at: null,
      });

      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        deps: harness.deps,
      });
      try {
        const pluginTok = await daemon.tokens.issue({
          surface: 'openclaw',
          label: 'OpenClaw Plugin',
        });
        const argusTok = await daemon.tokens.issue({
          surface: 'openclaw',
          label: 'Argus Secure Agent',
          is_secure_model_agent: true,
          approval_channels: [],
        });
        const cliTok = await createInitialCliToken(harness.credentials);
        const pushTok = await daemon.tokens.issue({
          surface: 'cli',
          label: 'Synthetic Push',
          grant: { kind: 'ingest', source: 'synthetic-push' },
        });

        // 1. Plugin token gets is_secure_model_agent: false, its own surface_token_id, and level-0 ReadScope into Verbs.
        const pRes = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.verbList,
          { input: { kind: 'items' }, turn: ownerTurn() },
          pluginTok.token,
        );
        expect(pRes.status).toBe(200);
        expect(harness.observedCallers.at(-1)?.surface_token_id).toBe(pluginTok.record.id);
        expect(harness.observedCallers.at(-1)?.is_secure_model_agent).toBe(false);
        expect(harness.observedCallers.at(-1)?.sender_is_owner).toBe(true);
        expect(harness.observedVerbScopes.at(-1)?.maxLevel).toBe(0);

        // 2. Argus token is distinct from plugin token, gets is_secure_model_agent: true, and level-10 ReadScope into Verbs.
        const aRes = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.verbList,
          { input: { kind: 'items' }, turn: ownerTurn() },
          argusTok.token,
        );
        expect(aRes.status).toBe(200);
        expect(harness.observedCallers.at(-1)?.surface_token_id).toBe(argusTok.record.id);
        expect(harness.observedCallers.at(-1)?.is_secure_model_agent).toBe(true);
        expect(harness.observedVerbScopes.at(-1)?.maxLevel).toBe(10);
        expect(argusTok.record.id).not.toBe(pluginTok.record.id);

        // 3. Smuggling is_secure_model_agent or surface_token_id in turn is rejected (400).
        const smuggle = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.verbList,
          { input: { kind: 'items' }, turn: { ...ownerTurn(), is_secure_model_agent: true } },
          pluginTok.token,
        );
        expect(smuggle.status).toBe(400);

        const nonVouchTok = await daemon.tokens.issue({
          surface: 'openclaw',
          label: 'Non-vouching surface token',
          may_vouch_owner_turn: false,
        });
        // 4. Non-vouching token cannot vouch owner turn: sender_is_owner: true is stripped to false;
        //    local CLI token can vouch owner turn for CLI commands.
        const nvRes = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.verbList,
          { input: { kind: 'items' }, turn: ownerTurn() },
          nonVouchTok.token,
        );
        expect(nvRes.status).toBe(200);
        expect(harness.observedCallers.at(-1)?.sender_is_owner).toBe(false);

        const cRes = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.verbList,
          { input: { kind: 'items' }, turn: { ...ownerTurn(), session_kind: 'cli' } },
          cliTok.token,
        );
        expect(cRes.status).toBe(200);
        expect(harness.observedCallers.at(-1)?.surface).toBe('cli');
        expect(harness.observedCallers.at(-1)?.sender_is_owner).toBe(true);

        // 5. Plugin cannot approve on dashboard_touch or mcp_elicitation; CAN approve on openclaw.
        const badChan = await postJson(
          daemon.url,
          '/v1/approvals/apr-1/decide',
          { decision: 'approve', channel: 'dashboard_touch' },
          pluginTok.token,
        );
        expect(badChan.status).toBe(403);

        // Smuggling unlock_session_id in JSON is rejected (400).
        const badUnlockField = await postJson(
          daemon.url,
          '/v1/approvals/apr-1/decide',
          { decision: 'approve', channel: 'openclaw', unlock_session_id: 'fake' },
          pluginTok.token,
        );
        expect(badUnlockField.status).toBe(400);

        // Argus has no approval channels -> refused.
        const argusApprove = await postJson(
          daemon.url,
          '/v1/approvals/apr-1/decide',
          { decision: 'approve', channel: 'openclaw' },
          argusTok.token,
        );
        expect(argusApprove.status).toBe(403);

        // Plugin approves on its allowed channel 'openclaw' -> 200.
        const okApprove = await postJson(
          daemon.url,
          '/v1/approvals/apr-1/decide',
          { decision: 'approve', channel: 'openclaw' },
          pluginTok.token,
        );
        expect(okApprove.status).toBe(200);
        expect(harness.observedApprovals).toHaveLength(1);
        expect(harness.observedApprovals[0]?.tokenId).toBe(pluginTok.record.id);

        // 6. Delivery ack records token attribution.
        const ack = await postJson(
          daemon.url,
          '/v1/delivery/del-1/ack',
          { status: 'sent', parts_sent: 1 },
          pluginTok.token,
        );
        expect(ack.status).toBe(200);
        expect(harness.observedAcks[0]?.tokenId).toBe(pluginTok.record.id);

        // 7. Push token can only hit /v1/ingest for its own source, never verbs/status.
        const pushVerb = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.verbList,
          { input: { kind: 'items' }, turn: ownerTurn() },
          pushTok.token,
        );
        expect(pushVerb.status).toBe(403);
        const pushWrongSource = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.ingest,
          { account_id: 'acc-1', source: 'synthetic-other', part: 'default', batch: { items: [] } },
          pushTok.token,
        );
        expect(pushWrongSource.status).toBe(403);
        const pushOk = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.ingest,
          {
            account_id: 'acc-1',
            source: 'synthetic-push',
            part: 'default',
            batch: {
              items: [{ part: 'default', external_id: 'e1', media_kind: 'text', saved_at: 1000 }],
            },
          },
          pushTok.token,
        );
        expect(pushOk.status).toBe(200);
        expect(((await pushOk.json()) as { accepted: number }).accepted).toBe(1);
      } finally {
        await daemon.stop();
      }
    });
  });

  test('call_id passthrough: maps running to HTTP without caching, passes current turn to gate, never cancels on disconnect', async () => {
    await withTempDir('olympus-l4-wait-', async (dir) => {
      const harness = createFakeEngineHarness({ dataDir: dir });
      harness.slowAnswerDelayMs = 80;
      const seenCallIds: Array<string | undefined> = [];

      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        deps: {
          ...harness.deps,
          gate: {
            ...harness.deps.gate,
            createGate(engine) {
              const inner = harness.deps.gate.createGate(engine);
              return {
                ...inner,
                async answer(caller, input) {
                  seenCallIds.push(input.call_id);
                  if (input.call_id === 'call-running-1' && seenCallIds.length === 1) {
                    return { status: 'running', call_id: 'call-running-1' };
                  }
                  return inner.answer(caller, input);
                },
              };
            },
          },
        },
      });
      try {
        const tokA = await daemon.tokens.issue({ surface: 'openclaw', label: 'A' });

        // Downstream { status: 'running', call_id } maps directly to HTTP 200 and is never cached.
        const first = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.verbAnswer,
          { input: { question: 'synthetic slow', call_id: 'call-running-1' }, turn: ownerTurn() },
          tokA.token,
        );
        expect(first.status).toBe(200);
        expect(await first.json()).toEqual({ status: 'running', call_id: 'call-running-1' });

        // Re-call with the same call_id goes through the gate again and receives the finished result.
        harness.slowAnswerDelayMs = 0;
        const second = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.verbAnswer,
          { input: { question: 'synthetic slow', call_id: 'call-running-1' }, turn: ownerTurn() },
          tokA.token,
        );
        expect(second.status).toBe(200);
        const secondBody = (await second.json()) as { status: string; answer?: string };
        expect(secondBody.status).toBe('done');
        expect(secondBody.answer).toBe('synthetic answer #1');
        expect(seenCallIds).toEqual(['call-running-1', 'call-running-1']);

        // Client disconnect never cancels an in-flight verb call.
        harness.slowAnswerDelayMs = 80;
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 10);
        await expect(
          fetch(`${daemon.url}${ENGINE_V1_ROUTES.verbAnswer}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA.token}` },
            body: JSON.stringify({
              input: { question: 'disconnect-test', call_id: 'call-disconnect-1' },
              turn: ownerTurn(),
            }),
            signal: ac.signal,
          }),
        ).rejects.toThrow();
        await new Promise((r) => setTimeout(r, 110));
        expect(harness.answerCompletedCount).toBe(2);
      } finally {
        await daemon.stop();
      }
    });
  });

  test('Freeze review F: file edit cannot raise privacy limits; status and doctor report unapprovedRaises until dashboard tap approves', async () => {
    await withTempDir('olympus-l4-limits-', async (dir) => {
      await writeFile(
        join(dir, 'limits.yaml'),
        'PRIVATE_MODEL_ANSWER_FLOW_CHARS: 3000\nLIST_DEFAULT_LIMIT: 25\n',
        'utf8',
      );
      let restarts = 0;
      const harness = createFakeEngineHarness({ dataDir: dir });
      const daemon = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        deps: harness.deps,
        passkeyVerifier: createTestWebAuthnVerifier(),
        restart: () => {
          restarts += 1;
        },
      });
      try {
        const dashTok = await daemon.tokens.issue({ surface: 'dashboard', label: 'Dashboard' });
        const pluginTok = await daemon.tokens.issue({ surface: 'openclaw', label: 'Plugin' });

        // File edit alone does NOT raise PRIVATE_MODEL_ANSWER_FLOW_CHARS.
        expect(daemon.getLimits().values.PRIVATE_MODEL_ANSWER_FLOW_CHARS).toBe(
          DEFAULT_LIMITS.PRIVATE_MODEL_ANSWER_FLOW_CHARS,
        );
        expect(daemon.getLimits().values.LIST_DEFAULT_LIMIT).toBe(25);
        expect(daemon.getLimits().unapprovedRaises).toEqual(['PRIVATE_MODEL_ANSWER_FLOW_CHARS']);

        // Management status shows unapproved_limit_raises through Gate.manage.
        const st = (await (
          await postJson(
            daemon.url,
            ENGINE_V1_ROUTES.manage,
            { operation: { action: 'status' }, turn: ownerTurn() },
            dashTok.token,
          )
        ).json()) as Extract<ManageResponse, { action: 'status' }>;
        expect(st.data.unapproved_limit_raises).toEqual(['PRIVATE_MODEL_ANSWER_FLOW_CHARS']);

        // doctor warns about unapproved raises.
        const docRes = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.manage,
          { operation: { action: 'doctor' }, turn: ownerTurn() },
          dashTok.token,
        );
        const doc = (await docRes.json()) as { checks: Array<{ name: string; status: string }> };
        expect(doc.checks.find((c) => c.name === 'limits')?.status).toBe('warn');

        // Non-dashboard surface cannot raise tap limit.
        const agentRaise = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.manage,
          {
            operation: {
              action: 'setup',
              op: 'set_limit',
              limit_name: 'PRIVATE_MODEL_ANSWER_FLOW_CHARS',
              limit_value: 3000,
            },
            turn: ownerTurn(),
          },
          pluginTok.token,
        );
        expect(agentRaise.status).toBe(403);

        // Claim dashboard via passkey (fresh touch) -> approve raise -> saves and requests restart (Wall 3).
        const origin = `http://localhost:${daemon.port}`;
        const auth = createSoftAuthenticator('localhost', origin);
        const ch = (await (
          await postJson(
            daemon.url,
            ENGINE_V1_ROUTES.unlockChallenge,
            { purpose: 'register', origin },
            dashTok.token,
          )
        ).json()) as { challenge_id: string; challenge: string };
        const reg = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.unlockVerifyPasskey,
          { challenge_id: ch.challenge_id, response_json: auth.register(ch.challenge) },
          dashTok.token,
        );
        const cookie = extractSessionCookie(reg.headers.get('set-cookie'));

        const approved = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.manage,
          {
            operation: {
              action: 'setup',
              op: 'set_limit',
              limit_name: 'PRIVATE_MODEL_ANSWER_FLOW_CHARS',
              limit_value: 3000,
            },
            turn: ownerTurn(),
          },
          dashTok.token,
          cookie,
        );
        expect(approved.status).toBe(200);
        expect(restarts).toBe(1);
        expect(daemon.getLimits().values.PRIVATE_MODEL_ANSWER_FLOW_CHARS).toBe(
          DEFAULT_LIMITS.PRIVATE_MODEL_ANSWER_FLOW_CHARS,
        );
      } finally {
        await daemon.stop();
      }
      // Fresh daemon started after restart applies the approved raise cleanly.
      const harness2 = createFakeEngineHarness({ dataDir: dir });
      const daemon2 = await startEngineDaemon({
        ...(await allocateTestInstall(dir)),
        holdDataFolder: createMemoryFolderHolder(),
        deps: harness2.deps,
      });
      try {
        expect(daemon2.getLimits().values.PRIVATE_MODEL_ANSWER_FLOW_CHARS).toBe(3000);
        expect(daemon2.getLimits().unapprovedRaises).toHaveLength(0);
        const statusData: StatusResponse = (
          (await (
            await postJson(
              daemon2.url,
              ENGINE_V1_ROUTES.manage,
              { operation: { action: 'status' }, turn: ownerTurn() },
              (
                await daemon2.tokens.issue({ surface: 'cli', label: 'CLI' })
              ).token,
            )
          ).json()) as Extract<ManageResponse, { action: 'status' }>
        ).data;
        expect(statusData.unapproved_limit_raises).toBeUndefined();
      } finally {
        await daemon2.stop();
      }
    });
  });

  test('plain thrown errors and sign-in failures never leak canary text to replies or logs', async () => {
    await withTempDir('olympus-l4-canary-', async (dir) => {
      const canary = 'canary-secret-never-echo-999';
      const customBaseUrl = 'https://dashboard.example.test';
      const harness = createFakeEngineHarness({
        dataDir: dir,
        signInDoor: {
          async openSignIn() {
            throw new Error(`open failed: ${canary}`);
          },
          async completeCallback() {
            throw new Error(`callback failed: ${canary}`);
          },
          async storeSecret() {},
        },
      });
      const baseGate = harness.deps.gate;
      const install = await allocateTestInstall(dir);
      const daemon = await startEngineDaemon({
        ...install,
        dashboardBaseUrl: customBaseUrl,
        holdDataFolder: createMemoryFolderHolder(),
        deps: {
          ...harness.deps,
          gate: {
            ...baseGate,
            createGate(engineDeps) {
              const inner = baseGate.createGate(engineDeps);
              return {
                ...inner,
                async list() {
                  throw new Error(`unexpected gate boom: ${canary}`);
                },
              };
            },
          },
        },
      });
      try {
        const cli = (await daemon.tokens.issue({ surface: 'cli', label: 'CLI' })).token;
        const logs: string[] = [];
        const record = (...args: unknown[]) => logs.push(args.map(String).join(' '));
        const { error, warn, info, log, debug } = console;
        try {
          Object.assign(console, {
            error: record,
            warn: record,
            info: record,
            log: record,
            debug: record,
          });

          const verbRes = await postJson(
            daemon.url,
            ENGINE_V1_ROUTES.verbList,
            { input: { kind: 'count' }, turn: ownerTurn() },
            cli,
          );
          expect(verbRes.status).toBe(500);
          const verbBody = await verbRes.text();
          expect(verbBody).not.toContain(canary);

          const openRes = await fetch(
            `${daemon.url}${ENGINE_V1_ROUTES.signInOpen}?token=${canary}`,
            {
              redirect: 'manual',
            },
          );
          expect(openRes.status).toBe(400);
          const openBody = await openRes.text();
          expect(openBody).toContain('Sign-in not completed');
          expect(openBody).not.toContain(canary);

          const badSecret = await postJson(
            daemon.url,
            ENGINE_V1_ROUTES.signInSecret,
            { kind: 'oauth_app', source: canary, client_id: '', extra: canary },
            cli,
          );
          expect(badSecret.status).toBe(400);
          const badSecretBody = (await badSecret.json()) as ApiErrorResponse;
          expect(badSecretBody.error).toEqual({ code: 'bad_request', message: 'Invalid request' });
          expect(JSON.stringify(badSecretBody)).not.toContain(canary);
        } finally {
          Object.assign(console, { error, warn, info, log, debug });
        }
        expect(logs.join('\n')).not.toContain(canary);

        // open_dashboard_link uses configured dashboardBaseUrl rather than inventing localhost.
        const linkRes = await postJson(
          daemon.url,
          ENGINE_V1_ROUTES.manage,
          { operation: { action: 'setup', op: 'open_dashboard_link' }, turn: ownerTurn() },
          cli,
        );
        expect(linkRes.status).toBe(200);
        const linkBody = (await linkRes.json()) as Extract<ManageResponse, { action: 'setup' }>;
        expect(linkBody.dashboard_url?.startsWith(`${customBaseUrl}/?link=`)).toBe(true);
      } finally {
        await daemon.stop();
      }
    });
  });
});
