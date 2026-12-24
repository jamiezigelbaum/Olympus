// Real end-to-end integration test of the composed Olympus 2.0 engine (L15).
// Zero mocks between engine, store, secret screen, queue, sort stage, verbs, gate, sources,
// X connector, CLI, MCP, and OpenClaw. Only the external X HTTP API and LLM calls are in-process.

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { whatsappConnector } from '@olympus/connector-whatsapp';
import { createXConnector } from '@olympus/connector-x';
import {
  LEVEL_PRIVATE,
  LEVEL_SECRET,
  LEVEL_SECURE,
  accountHelperFolder,
  createPrivateReadScope,
  createElevatedReadScope,
  type ModelJob,
  type ModelJobInputMap,
  type ModelRouter,
  type ModelRunResult,
  type ModelSpec,
} from '@olympus/memory-core';
import { createSecretScreen } from '@olympus/memory-core/secrets';
import { openStore } from '@olympus/memory-core/store';
import { afterAll, beforeAll, describe, expect, test } from '../../../testkit.ts';
import { ENGINE_V1_ROUTES } from '../src/engine/api-types.ts';
import type { EngineDaemon } from '../src/engine/daemon.ts';
import { startComposedEngine } from '../src/engine/main.ts';
import { createInitialCliToken } from '../src/engine/tokens.ts';
import { createCliSurfaceClient, runCli } from '../src/surfaces/cli/main.ts';
import { createEngineSurfaceClient } from '../src/surfaces/mcp/client.ts';
import { createMcpServer } from '../src/surfaces/mcp/server.ts';
import { createOpenClawPlugin } from '../src/surfaces/openclaw/plugin.ts';
import type {
  OpenClawPluginApi,
  OpenClawPluginToolContext,
  OpenClawToolResult,
} from '../src/surfaces/openclaw/types.ts';

const APOLLO_TEXT = 'Project Apollo launch date is 14 January 2027 in Seattle.';
const SECURE_TEXT = 'Private medical record: MRI results show a completely clear lumbar spine.';
const SECRET_TEXT = `Backup credential token ${'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyzABCD'} do not share.`;
const WHATSAPP_TEXT = 'Dinner reservation is confirmed for 8pm at Canlis.';

function createDeterministicModelRouter(): ModelRouter {
  const sortSpec: ModelSpec = {
    short_name: 'test-sort',
    provider: 'local',
    provider_model_id: 'test-sort',
    trust_kind: 'local',
    trust_label: 'on this computer',
    context_window: 32_768,
    capabilities: { structured_output: true },
  };
  const answerSpec: ModelSpec = {
    short_name: 'test-answer',
    provider: 'local',
    provider_model_id: 'test-answer',
    trust_kind: 'local',
    trust_label: 'on this computer',
    context_window: 32_768,
    capabilities: { structured_output: true },
  };
  const embedSpec: ModelSpec = {
    short_name: 'test-embed',
    provider: 'local',
    provider_model_id: 'test-embed',
    trust_kind: 'local',
    trust_label: 'on this computer',
    capabilities: {},
  };

  const specs: Partial<Record<ModelJob, ModelSpec>> = {
    sort: sortSpec,
    answer: answerSpec,
    embed: embedSpec,
  };

  return {
    getActiveModel(job) {
      return specs[job] ?? null;
    },
    listJobAssignments() {
      return (['sort', 'answer', 'embed', 'rerank', 'transcribe', 'see'] as const).map((job) => ({
        job,
        chain: specs[job] ? [specs[job]!] : [],
        active: specs[job] ?? null,
        reason: specs[job] ? 'test-router' : 'unconfigured',
      }));
    },
    async run<J extends ModelJob>(job: J, input: ModelJobInputMap[J]): Promise<ModelRunResult<J>> {
      if (job === 'sort') {
        const sortIn = input as ModelJobInputMap['sort'];
        const verdicts = sortIn.items.map((item) => {
          const isMedical = /medical|MRI/i.test(item.text);
          return {
            item_id: item.item_id,
            window_index: item.window_index,
            level: isMedical ? LEVEL_SECURE : LEVEL_PRIVATE,
            reason: isMedical ? 'medical' : 'other',
          };
        });
        return {
          job,
          output: { verdicts },
          model_short_name: sortSpec.short_name,
          provider: sortSpec.provider,
          trust_kind: sortSpec.trust_kind,
          latency_ms: 1,
          spend: null,
        } as unknown as ModelRunResult<J>;
      }

      if (job === 'embed') {
        const embedIn = input as ModelJobInputMap['embed'];
        const embeddings = embedIn.items.map((item) => {
          const text = item.text ?? '';
          const v = new Float32Array(8);
          if (/apollo|launch|seattle/i.test(text)) v[0] = 1;
          else if (/medical|mri|lumbar/i.test(text)) v[1] = 1;
          else if (/canlis|dinner|reservation/i.test(text)) v[3] = 1;
          else v[2] = 1;
          return { id: item.id, vector: v, dim: 8 };
        });
        return {
          job,
          output: { vectors: embeddings, dimensions: 8 },
          model_short_name: embedSpec.short_name,
          provider: embedSpec.provider,
          trust_kind: embedSpec.trust_kind,
          latency_ms: 1,
          spend: null,
        } as unknown as ModelRunResult<J>;
      }

      if (job === 'answer') {
        const ansIn = input as ModelJobInputMap['answer'];
        const patterns: Array<[string, string]> = [
          ['14 January 2027 in Seattle', 'Project Apollo launches on 14 January 2027 in Seattle.'],
          ['8pm at Canlis', 'Dinner reservation is at 8pm at Canlis.'],
        ];
        for (const [needle, reply] of patterns) {
          const hit = ansIn.evidence.find((e) => e.text.includes(needle));
          if (hit) {
            const relStart = hit.text.indexOf(needle);
            const start = hit.start_char + (relStart >= 0 ? relStart : 0);
            const end = start + (relStart >= 0 ? needle.length : hit.text.length);
            return {
              job,
              output: {
                text: reply,
                citations: [{ item_id: hit.item_id, start_char: start, end_char: end }],
              },
              model_short_name: answerSpec.short_name,
              provider: answerSpec.provider,
              trust_kind: answerSpec.trust_kind,
              latency_ms: 1,
              spend: null,
            } as unknown as ModelRunResult<J>;
          }
        }
        return {
          job,
          output: { text: 'Not found in the available evidence.', citations: [] },
          model_short_name: answerSpec.short_name,
          provider: answerSpec.provider,
          trust_kind: answerSpec.trust_kind,
          latency_ms: 1,
          spend: null,
        } as unknown as ModelRunResult<J>;
      }

      throw new Error(`Unexpected test model job: ${job}`);
    },
  };
}

async function startFakeXServer(): Promise<{
  readonly origin: string;
  readonly close: () => Promise<void>;
}> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/2/oauth2/token') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          token_type: 'bearer',
          access_token: 'x-test-access-token',
          refresh_token: 'x-test-refresh-token',
          expires_in: 7200,
          scope: 'tweet.read users.read bookmark.read offline.access',
        }),
      );
      return;
    }

    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ title: 'Unauthorized' }));
      return;
    }

    if (url.pathname === '/2/users/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: { id: 'u_owner_1', name: 'Jamie Test', username: 'jamietest' },
        }),
      );
      return;
    }

    if (url.pathname === '/2/users/u_owner_1/tweets') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'tw_own_1',
              text: 'Published my own studio note about acoustics and glass.',
              author_id: 'u_owner_1',
              created_at: '2026-12-04T12:00:00.000Z',
            },
          ],
          includes: {
            users: [{ id: 'u_owner_1', name: 'Jamie Test', username: 'jamietest' }],
          },
          meta: { result_count: 1 },
        }),
      );
      return;
    }

    if (url.pathname === '/2/users/u_owner_1/bookmarks/folders') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
      return;
    }

    if (url.pathname === '/2/users/u_owner_1/bookmarks') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            {
              id: 'tw_apollo_1',
              text: APOLLO_TEXT,
              author_id: 'u_author_1',
              created_at: '2026-12-01T12:00:00.000Z',
            },
            {
              id: 'tw_secure_2',
              text: SECURE_TEXT,
              author_id: 'u_author_2',
              created_at: '2026-12-02T12:00:00.000Z',
            },
            {
              id: 'tw_secret_3',
              text: SECRET_TEXT,
              author_id: 'u_author_3',
              created_at: '2026-12-03T12:00:00.000Z',
            },
          ],
          includes: {
            users: [
              { id: 'u_author_1', name: 'Alex Launch', username: 'alexlaunch' },
              { id: 'u_author_2', name: 'Dr. Rivera', username: 'drrivera' },
              { id: 'u_author_3', name: 'Ops Bot', username: 'opsbot' },
            ],
          },
          meta: { result_count: 3 },
        }),
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ title: 'Not Found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function getFreePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  assert.ok(addr && typeof addr === 'object');
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe('Olympus 2.0 real end-to-end composed engine (L15)', () => {
  let rootDir = '';
  let dataDir = '';
  let binDir = '';
  let fakeX!: Awaited<ReturnType<typeof startFakeXServer>>;
  let engine!: EngineDaemon;
  let cliToken = '';
  let mcpToken = '';
  let openclawToken = '';
  let dashboardToken = '';
  let dashboardCookie = '';
  let xConnectorInstance!: ReturnType<typeof createXConnector>;

  async function waitForQueueDrain(): Promise<void> {
    const deadline = Date.now() + 10_000;
    let lastQStatus = await engine.queue.status();
    while (Date.now() < deadline) {
      lastQStatus = await engine.queue.status();
      if (
        lastQStatus.total_pending === 0 &&
        lastQStatus.in_flight_writes === 0 &&
        lastQStatus.active_syncs === 0
      ) {
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (lastQStatus.total_pending > 0 || lastQStatus.total_parked > 0) {
      console.error('[e2e] queue did not drain:', JSON.stringify(lastQStatus));
    }
  }

  async function approveById(approvalId: string): Promise<void> {
    const decideRes = await fetch(
      `${engine.url}${ENGINE_V1_ROUTES.approvalDecide.replace(':approval_id', approvalId)}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${dashboardToken}`,
          cookie: dashboardCookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve', channel: 'dashboard_touch' }),
      },
    );
    expect(decideRes.status).toBe(200);
  }

  beforeAll(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'olympus-v2-e2e-'));
    dataDir = join(rootDir, 'data');
    binDir = join(rootDir, 'bin');
    await mkdir(binDir, { recursive: true });
    // Minimal real executable helper for WhatsApp pairing in E2E.
    const waBridgePath = join(binDir, 'olympus-whatsapp-bridge');
    await writeFile(
      waBridgePath,
      [
        '#!/bin/sh',
        'set -e',
        'PATH=/bin:/usr/bin',
        'DIR="$OLYMPUS_WHATSAPP_STATE_DIR"',
        'mkdir -p "$DIR/spool"',
        'if [ "$1" = "--pair-only" ]; then',
        '  printf "PNG_STUB" > "$DIR/qr.png"',
        '  printf \'{"status":"linked","external_account_id":"15551234567@s.whatsapp.net","display_name":"Jamie WA"}\' > "$DIR/pairing-status.json"',
        '  printf \'{"paired":true,"connected":true,"jid":"15551234567@s.whatsapp.net","display_name":"Jamie WA"}\' > "$DIR/native-service-readiness.json"',
        '  exit 0',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
      'utf8',
    );
    await chmod(waBridgePath, 0o755);

    fakeX = await startFakeXServer();

    const baseX = createXConnector({ apiBaseUrl: `${fakeX.origin}/2` });
    xConnectorInstance = {
      ...baseX,
      descriptor: {
        ...baseX.descriptor,
        auth:
          baseX.descriptor.auth.kind === 'oauth2'
            ? {
                ...baseX.descriptor.auth,
                tokenUrl: `${fakeX.origin}/2/oauth2/token`,
              }
            : baseX.descriptor.auth,
      },
    };

    // Start the real composed engine on a free loopback port.
    const enginePort = await getFreePort();
    engine = await startComposedEngine({
      dataDir,
      installBinDir: binDir,
      host: '127.0.0.1',
      port: enginePort,
      connectors: [xConnectorInstance, whatsappConnector],
      createModels: () => createDeterministicModelRouter(),
      installSignalHandlers: false,
    });

    // Issue real surface tokens: initial CLI token, MCP token, and OpenClaw private-model token.
    const issuedCli = await engine.tokens.issue({ surface: 'cli', label: 'E2E CLI' });
    cliToken = issuedCli.token;
    const issuedMcp = await engine.tokens.issue({ surface: 'mcp', label: 'E2E MCP' });
    mcpToken = issuedMcp.token;
    const issuedOc = await engine.tokens.issue({
      surface: 'openclaw',
      label: 'E2E OpenClaw',
      is_secure_model_agent: false,
    });
    openclawToken = issuedOc.token;

    // Verify createInitialCliToken mints may_vouch_owner_turn = true.
    const memCreds = new Map<string, string>();
    const initialCli = await createInitialCliToken({
      async get(key) {
        const secret = memCreds.get(key);
        return secret === undefined ? null : { key, secret, updated_at: 0 };
      },
      async set(key, value) {
        memCreds.set(key, value);
      },
      async delete(key) {
        return memCreds.delete(key);
      },
      async listKeys(prefix) {
        return [...memCreds.keys()].filter((k) => !prefix || k.startsWith(prefix));
      },
      async withRefreshLock(_id, fn) {
        return fn();
      },
    });
    expect(initialCli.record.may_vouch_owner_turn).toBe(true);
    expect(issuedCli.record.may_vouch_owner_turn).toBe(true);

    const issuedDash = await engine.tokens.issue({
      surface: 'dashboard',
      label: 'E2E Dashboard',
    });
    dashboardToken = issuedDash.token;

    // Claim phrase unlock once so we can approve OAuth connect_source via real approval API.
    const setupRes = await fetch(`${engine.url}${ENGINE_V1_ROUTES.unlockVerifyPhrase}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${dashboardToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ purpose: 'setup', phrase: 'e2e-owner-passphrase-1234' }),
    });
    expect(setupRes.status).toBe(200);
    const setCookie = setupRes.headers.get('set-cookie') ?? '';
    dashboardCookie = setCookie.split(';')[0] ?? '';
    assert.ok(dashboardCookie.length > 0);
  }, 30_000);

  afterAll(async () => {
    await engine?.stop();
    await fakeX?.close();
    if (rootDir) await rm(rootDir, { recursive: true, force: true });
  }, 15_000);

  test('1. CLI status & doctor work with initial CLI token, and X connects + syncs end-to-end', async () => {
    const cliClient = createCliSurfaceClient({ baseUrl: engine.url, token: cliToken });
    const statusRes = await runCli(['status', '--json'], { client: cliClient });
    expect(statusRes.exitCode).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as { engine_version: string };
    expect(statusJson.engine_version).toBeTruthy();

    const doctorRes = await runCli(['doctor', '--json'], { client: cliClient });
    expect(doctorRes.exitCode).toBe(0);

    const xSourceId = xConnectorInstance.descriptor.sourceId;

    // Register X OAuth app credentials via /v1/sign-in/secret using the CLI token.
    const secretRes = await fetch(`${engine.url}${ENGINE_V1_ROUTES.signInSecret}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cliToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'oauth_app',
        source: xSourceId,
        client_id: 'e2e-x-client-id',
        client_secret: 'e2e-x-client-secret',
      }),
    });
    expect(secretRes.status).toBe(200);

    // Request connect_source for X -> requires owner approval tap.
    const turn = {
      session_id: 'e2e-cli-connect',
      session_kind: 'cli' as const,
      sender_is_owner: true,
      supports_direct_send: false,
      approval_channel: 'approval_page' as const,
    };
    const firstConnect = await cliClient.manage(
      { action: 'setup', op: 'connect_source', source: xSourceId },
      turn,
    );
    assert.equal(firstConnect.status, 'done');
    assert.equal(firstConnect.action, 'setup');
    const approvalId = firstConnect.approval_required?.approval_id;
    assert.ok(approvalId, 'connect_source should require owner approval');

    // Approve via real /v1/approvals/:id/decide with unlocked dashboard token + session cookie.
    const decideRes = await fetch(
      `${engine.url}${ENGINE_V1_ROUTES.approvalDecide.replace(':approval_id', approvalId)}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${dashboardToken}`,
          cookie: dashboardCookie,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ decision: 'approve', channel: 'dashboard_touch' }),
      },
    );
    expect(decideRes.status).toBe(200);

    // Repeat connect_source -> returns engine's /v1/sign-in/open URL (validating X's https://x.com authUrl!).
    const secondConnect = await cliClient.manageTyped(
      { action: 'setup', op: 'connect_source', source: xSourceId },
      turn,
    );
    assert.equal(secondConnect.status, 'done');
    assert.equal(secondConnect.action, 'setup');
    assert.equal(secondConnect.sign_in?.kind, 'open_address');
    const openUrl = secondConnect.sign_in.address;

    // Follow /v1/sign-in/open -> sets sign-in cookie and redirects to https://x.com/i/oauth2/authorize?...
    const openRes = await fetch(openUrl, { redirect: 'manual' });
    expect(openRes.status).toBe(302);
    const location = openRes.headers.get('location') ?? '';
    expect(location.startsWith('https://x.com/i/oauth2/authorize')).toBe(true);
    const state = new URL(location).searchParams.get('state') ?? '';
    assert.ok(state.length > 0);
    const signInCookie = (openRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    assert.ok(signInCookie.length > 0);

    // Complete OAuth callback -> exchanges code against fake X /2/oauth2/token and activates account.
    const cbRes = await fetch(
      `${engine.url}${ENGINE_V1_ROUTES.signInCallback}?state=${encodeURIComponent(state)}&code=e2e-auth-code`,
      { headers: { cookie: signInCookie } },
    );
    expect(cbRes.status).toBe(200);

    // Sync X now via real sync_now -> ingests Private Apollo, Secure MRI, and Secret token bookmarks.
    const syncRes = await cliClient.manage(
      { action: 'setup', op: 'sync_now', source: xSourceId },
      turn,
    );
    assert.equal(syncRes.status, 'done');

    // Wait briefly for the real background queue to finish screen -> judge -> embed.
    const deadline = Date.now() + 10_000;
    let lastQStatus = await engine.queue.status();
    while (Date.now() < deadline) {
      lastQStatus = await engine.queue.status();
      if (
        lastQStatus.total_pending === 0 &&
        lastQStatus.in_flight_writes === 0 &&
        lastQStatus.active_syncs === 0
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (lastQStatus.total_pending > 0 || lastQStatus.total_parked > 0) {
      console.error('[e2e] queue did not drain:', JSON.stringify(lastQStatus));
    }

    const postStatus = await runCli(['status', '--json'], { client: cliClient });
    expect(postStatus.exitCode).toBe(0);
    const postJson = JSON.parse(postStatus.stdout) as {
      sources: Array<{ source: string; part: string; display_name: string; item_count: number }>;
    };
    const xBookmarks = postJson.sources.find(
      (s) => s.source === xSourceId && s.part === 'bookmarks',
    );
    const xPosts = postJson.sources.find((s) => s.source === xSourceId && s.part === 'posts');
    assert.ok(xBookmarks, 'X bookmarks account should appear in status');
    assert.ok(xPosts, 'X posts secondary part account should appear in status');
    expect(xBookmarks.display_name).toBe('Jamie Test (@jamietest)');
    expect(xPosts.display_name).toBe('Jamie Test (@jamietest)');
    expect(xBookmarks.item_count).toBeGreaterThanOrEqual(2);
    expect(xPosts.item_count).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test('2. CLI list, search, read, and answer return real cited answers and enforce Private/Secure/Secret walls', async () => {
    const cliClient = createCliSurfaceClient({ baseUrl: engine.url, token: cliToken });

    const listRes = await runCli(['list', '--json'], { client: cliClient });
    expect(listRes.exitCode).toBe(0);
    expect(listRes.stdout).not.toContain('ghp_1234567890');
    expect(listRes.stdout).not.toContain('lumbar spine');

    const searchRes = await runCli(['search', 'Apollo', '--json'], { client: cliClient });
    expect(searchRes.exitCode).toBe(0);
    expect(searchRes.stdout).toContain('14 January 2027');

    const ansRes = await runCli(['answer', 'When is Project Apollo launching?', '--json'], {
      client: cliClient,
    });
    expect(ansRes.exitCode).toBe(0);
    const ansJson = JSON.parse(ansRes.stdout) as {
      status: string;
      answer: string;
      citations: Array<{ item_id: string; start_char: number; end_char: number }>;
    };
    expect(ansJson.status).toBe('done');
    expect(ansJson.answer).toContain('14 January 2027 in Seattle');
    expect(ansJson.citations.length).toBe(1);
    expect(ansJson.citations[0]!.end_char).toBeGreaterThan(ansJson.citations[0]!.start_char);

    // Asking about the Secure medical note must withhold Secure text on the CLI.
    const secureAnsRes = await runCli(
      ['answer', 'What did the MRI lumbar results show?', '--json'],
      {
        client: cliClient,
      },
    );
    expect(secureAnsRes.exitCode).toBe(0);
    expect(secureAnsRes.stdout).not.toContain('lumbar spine');
    expect(secureAnsRes.stdout).toContain('Confidential, needs your approval');
  }, 15_000);

  test('3. MCP server works end-to-end with session_kind "local_mcp" and enforces Secure walls', async () => {
    const mcpClient = createEngineSurfaceClient({
      baseUrl: engine.url,
      token: mcpToken,
      surfaceKind: 'mcp',
    });
    const mcpServer = createMcpServer({ client: mcpClient });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'e2e-mcp-client', version: '1.0.0' });
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'olympus_answer',
        'olympus_list',
        'olympus_manage',
        'olympus_read',
        'olympus_search',
      ]);

      const searchOut = await client.callTool({
        name: 'olympus_search',
        arguments: { query: 'Apollo' },
      });
      const searchText = JSON.stringify(searchOut);
      expect(searchText).toContain('14 January 2027');
      expect(searchText).not.toContain('ghp_1234567890');

      const ansOut = await client.callTool({
        name: 'olympus_answer',
        arguments: { question: 'When is Project Apollo launching?' },
      });
      expect(ansOut.isError).not.toBe(true);
      const ansText = JSON.stringify(ansOut);
      expect(ansText).toContain('14 January 2027 in Seattle');
    } finally {
      await client.close();
      await mcpServer.close();
    }
  }, 15_000);

  test('4. OpenClaw plugin works end-to-end with scheduled_job: null and produces a real cited answer', async () => {
    const tokenFile = join(rootDir, 'openclaw.token');
    await writeFile(tokenFile, openclawToken, 'utf8');

    const registeredTools = new Map<
      string,
      (ctx?: OpenClawPluginToolContext) => {
        execute: (id: string, params: unknown) => Promise<OpenClawToolResult>;
      }
    >();

    const fakeApi: OpenClawPluginApi = {
      config: {},
      pluginConfig: {
        baseUrl: engine.url,
      },
      registerService: () => {},
      on: () => {},
      registerTool(factory, opts) {
        if (opts?.name && typeof factory === 'function') registeredTools.set(opts.name, factory);
      },
    };

    const plugin = createOpenClawPlugin({
      baseUrl: engine.url,
      bearerToken: openclawToken,
    });
    plugin.register(fakeApi);

    const dmCtx: OpenClawPluginToolContext = {
      sessionId: 'oc-e2e-dm-1',
      sessionKey: 'agent:main:dm:owner',
      runId: 'run-e2e-1',
      senderIsOwner: true,
    };

    const listTool = registeredTools.get('olympus_list')!(dmCtx);
    const listOut = await listTool.execute('call-list-1', {});
    expect(listOut.isError).not.toBe(true);
    const listText = listOut.content.map((c) => c.text).join('\n');
    expect(listText).not.toContain('ghp_1234567890');
    expect(listText).not.toContain('lumbar spine');

    const ansTool = registeredTools.get('olympus_answer')!(dmCtx);
    const ansOut = await ansTool.execute('call-ans-1', {
      question: 'When is Project Apollo launching?',
    });
    expect(ansOut.isError).not.toBe(true);
    const ansText = ansOut.content.map((c) => c.text).join('\n');
    expect(ansText).toContain('14 January 2027 in Seattle');
  }, 15_000);

  test('5. Store mergeConversationRules never weakens protection when joining Private + unruled conversations', async () => {
    const mergeDir = join(rootDir, 'merge-privacy-check');
    const store = await openStore(mergeDir, {
      limits: engine.getLimits().values,
      secretScreen: createSecretScreen(),
    });
    try {
      const acct = await store.upsertAccount({
        id: 'acct_chat_1',
        source: 'chat_test',
        part: 'messages',
        external_account_id: 'self@chat.test',
        display_name: 'Owner',
      });
      const convStay = await store.upsertConversation({
        account_id: acct.id,
        external_id: 'chat_stay',
        title: 'Private Chat',
        kind: 'dm',
      });
      const convGo = await store.upsertConversation({
        account_id: acct.id,
        external_id: 'chat_go',
        title: 'Unruled Chat',
        kind: 'dm',
      });

      // Lower convStay to Private; leave convGo unruled (default Secure).
      await store.upsertOwnerRule({
        target_kind: 'conversation',
        target_id: convStay.id,
        rule_kind: 'tier',
        tier: LEVEL_PRIVATE,
        source_origin: 'dashboard',
      });

      const itemGo = await store.upsertItem({
        account_id: acct.id,
        source: 'chat_test',
        part: 'messages',
        external_id: 'msg_go_1',
        conversation_id: convGo.id,
        media_kind: 'text',
        body_text: 'Sensitive unruled conversation message',
        authored_at: 1_700_000_000_000,
      });

      // Join convGo into convStay via alias_external_ids.
      await store.upsertConversation({
        account_id: acct.id,
        external_id: 'chat_stay',
        alias_external_ids: ['chat_go'],
        title: 'Merged Chat',
        kind: 'dm',
      });

      const privScope = createPrivateReadScope('e2e-check');
      const elevated = createElevatedReadScope({
        maxLevel: LEVEL_SECURE,
        callerId: 'e2e-check',
        reason: 'e2e-verify',
      });
      const underPrivate = await store.getItem(privScope, itemGo.item_id);
      const underElevated = await store.getItem(elevated, itemGo.item_id);
      expect(underElevated?.tier).toBe(LEVEL_SECURE);
      expect(underPrivate?.content_withheld).toBe(true);
      expect(underPrivate?.body_text).toBeNull();
    } finally {
      await store.close();
    }
  });

  test('6. Approval + OpenClaw byte-exact direct-send + /v1/delivery/ack keeps Secure text off the model', async () => {
    await engine.policy.transact(() => ({
      write: true,
      patch: {
        owner_direct_send_target: 'chat:owner_123',
        secure_send_mode: 'ask_me_first',
      },
      result: undefined,
    }));

    const cliClient = createCliSurfaceClient({ baseUrl: engine.url, token: cliToken });
    const listRes = await runCli(['list', '--json'], { client: cliClient });
    expect(listRes.exitCode).toBe(0);
    const listed = JSON.parse(listRes.stdout) as {
      items: Array<{ item_id: string; secure: boolean }>;
    };
    const secureItem = listed.items.find((i) => i.secure === true);
    assert.ok(secureItem, 'Secure MRI item should be listed with withheld body');

    const sentBatches: Array<{ channel: string; to: string; texts: string[] }> = [];
    const registeredTools = new Map<
      string,
      (ctx?: OpenClawPluginToolContext) => {
        execute: (id: string, params: unknown) => Promise<OpenClawToolResult>;
      }
    >();
    const fakeApi: OpenClawPluginApi = {
      config: {},
      pluginConfig: { baseUrl: engine.url },
      registerService: () => {},
      on: () => {},
      registerTool(factory, opts) {
        if (opts?.name && typeof factory === 'function') registeredTools.set(opts.name, factory);
      },
    };
    const plugin = createOpenClawPlugin({
      baseUrl: engine.url,
      bearerToken: openclawToken,
      sendDurableMessageBatch: async (params) => {
        const texts = params.payloads.map((p) => p.text ?? '');
        sentBatches.push({ channel: params.channel, to: params.to, texts });
        return {
          status: 'sent',
          results: [],
          receipt: { channel: params.channel, to: params.to, messageId: 'e2e-msg-1' },
          payloadOutcomes: params.payloads.map((_, index) => ({ index, status: 'sent' as const })),
        } as unknown as Awaited<
          ReturnType<
            NonNullable<Parameters<typeof createOpenClawPlugin>[0]>['sendDurableMessageBatch'] & {}
          >
        >;
      },
    });
    plugin.register(fakeApi);

    const dmCtx: OpenClawPluginToolContext = {
      sessionId: 'oc-e2e-direct-send',
      sessionKey: 'agent:main:dm:owner',
      runId: 'run-e2e-ds-1',
      senderIsOwner: true,
    };
    const readTool = registeredTools.get('olympus_read')!(dmCtx);

    // 6a. Reading Secure item without send_to_owner (to private model) requires owner approval and leaks no Secure text.
    const modelRead = await readTool.execute('call-ds-0', {
      item_ids: [secureItem.item_id],
    });
    const modelReadText = modelRead.content.map((c) => c.text).join('\n');
    expect(modelReadText).not.toContain('lumbar spine');
    const modelApprovalId = (
      modelRead.details as { approval_required?: { approval_id?: string } } | undefined
    )?.approval_required?.approval_id;
    assert.ok(modelApprovalId, 'Reading Secure item to private model must require owner approval');

    // 6b. Reading Secure item with send_to_owner under ask_every_time also requires approval first,
    // then delivers byte-exact text to owner_target and confirms via /v1/delivery/ack without leaking to the model.
    const firstRead = await readTool.execute('call-ds-1', {
      item_ids: [secureItem.item_id],
      send_to_owner: true,
    });
    const firstText = firstRead.content.map((c) => c.text).join('\n');
    expect(firstText).not.toContain('lumbar spine');
    const approvalId = (
      firstRead.details as { approval_required?: { approval_id?: string } } | undefined
    )?.approval_required?.approval_id;
    assert.ok(approvalId, 'Direct-send under ask_every_time must require owner approval');

    await approveById(approvalId);

    const secondRead = await readTool.execute('call-ds-2', {
      item_ids: [secureItem.item_id],
      send_to_owner: true,
    });
    expect(secondRead.isError).not.toBe(true);
    const secondText = secondRead.content.map((c) => c.text).join('\n');
    expect(secondText).not.toContain('lumbar spine');
    expect(secondText).toContain('sent_to_owner');
    expect(sentBatches.length).toBe(1);
    expect(sentBatches[0]!.channel).toBe('chat');
    expect(sentBatches[0]!.to).toBe('owner_123');
    expect(sentBatches[0]!.texts.join('\n')).toContain(SECURE_TEXT);
  }, 15_000);

  test('7. WhatsApp custom_session pairing + spool sync + search/answer end-to-end', async () => {
    const cliClient = createCliSurfaceClient({ baseUrl: engine.url, token: cliToken });
    const turn = {
      session_id: 'e2e-cli-wa',
      session_kind: 'cli' as const,
      sender_is_owner: true,
      supports_direct_send: false,
      approval_channel: 'approval_page' as const,
    };

    const waSourceId = whatsappConnector.descriptor.sourceId;
    const connectWithTap = async () => {
      const req = await cliClient.manageTyped(
        { action: 'setup', op: 'connect_source', source: waSourceId },
        turn,
      );
      assert.equal(req.status, 'done');
      assert.equal(req.action, 'setup');
      if (req.approval_required?.approval_id) {
        await approveById(req.approval_required.approval_id);
        const afterTap = await cliClient.manageTyped(
          { action: 'setup', op: 'connect_source', source: waSourceId },
          turn,
        );
        assert.equal(afterTap.status, 'done');
        assert.equal(afterTap.action, 'setup');
        return afterTap;
      }
      return req;
    };

    // First begin spawns olympus-whatsapp-bridge --pair-only (wait: false). If qr.png is not flushed
    // before the immediate read, wait briefly and call connect_source again to receive the QR step.
    let beginRes = await connectWithTap();
    if (!beginRes.sign_in) {
      await new Promise((r) => setTimeout(r, 150));
      beginRes = await connectWithTap();
    }
    expect(beginRes.sign_in?.kind).toBe('show_code');
    const pendingAccountId =
      typeof beginRes.detail?.account_id === 'string' ? beginRes.detail.account_id : undefined;
    assert.ok(pendingAccountId, 'custom_session begin should return pending account_id in detail');

    // Finish checks pairing-status.json + native-service-readiness.json and creates the WhatsApp account.
    const finishRes = await cliClient.manageTyped(
      { action: 'setup', op: 'connect_source', source: waSourceId, account_id: pendingAccountId },
      turn,
    );
    assert.equal(finishRes.status, 'done');
    assert.equal(finishRes.action, 'setup');
    assert.equal(
      finishRes.sign_in?.kind,
      'done',
      `Expected finish sign_in done, got: ${JSON.stringify(finishRes)}`,
    );

    const statusBefore = JSON.parse(
      (await runCli(['status', '--json'], { client: cliClient })).stdout,
    ) as { sources: Array<{ account_id: string; source: string }> };
    const waAcct = statusBefore.sources.find((s) => s.source === waSourceId);
    assert.ok(waAcct, 'WhatsApp account should be created after finish');

    // Write a real bridge spool JSONL record into the account's helper directory.
    const helperDir = accountHelperFolder(dataDir, waAcct.account_id);
    const spoolDir = join(helperDir, 'spool');
    await mkdir(spoolDir, { recursive: true });
    await writeFile(
      join(spoolDir, '001.jsonl'),
      `${JSON.stringify({
        id: 'wa_msg_canlis_1',
        chat_jid: '15559990000@s.whatsapp.net',
        chat_name: 'Sam',
        sender_jid: '15559990000@s.whatsapp.net',
        sender_name: 'Sam',
        timestamp: 1_765_000_000_000,
        text: WHATSAPP_TEXT,
        message_kind: 'message',
      })}\n`,
      'utf8',
    );

    const syncRes = await cliClient.manage(
      { action: 'setup', op: 'sync_now', source: waSourceId },
      turn,
    );
    assert.equal(syncRes.status, 'done');
    await waitForQueueDrain();

    const searchRes = await runCli(['search', 'Canlis', '--json'], { client: cliClient });
    expect(searchRes.exitCode).toBe(0);
    expect(searchRes.stdout).toContain('8pm at Canlis');

    const ansRes = await runCli(['answer', 'Where is the dinner reservation?', '--json'], {
      client: cliClient,
    });
    expect(ansRes.exitCode).toBe(0);
    const ansJson = JSON.parse(ansRes.stdout) as {
      status: string;
      answer: string;
      citations: Array<{ item_id: string }>;
    };
    expect(ansJson.status).toBe('done');
    expect(ansJson.answer).toContain('8pm at Canlis');
    expect(ansJson.citations.length).toBe(1);
  }, 20_000);

  test('8. Secret finality + engine restart durability across dataDir', async () => {
    const cliClient = createCliSurfaceClient({ baseUrl: engine.url, token: cliToken });
    const searchApollo = JSON.parse(
      (await runCli(['search', 'Apollo', '--json'], { client: cliClient })).stdout,
    ) as { hits: Array<{ item_id: string }> };
    const apolloId = searchApollo.hits[0]?.item_id;
    assert.ok(apolloId, 'Apollo item should exist before Secret promotion');

    // Mark Apollo as Secret through real privacy manage op -> requires approval, then purges irreversibly.
    const turn = {
      session_id: 'e2e-cli-secret',
      session_kind: 'cli' as const,
      sender_is_owner: true,
      supports_direct_send: false,
      approval_channel: 'approval_page' as const,
    };
    const promoteReq = await cliClient.manage(
      { action: 'privacy', op: 'set_item_level', item_id: apolloId, level: LEVEL_SECRET },
      turn,
    );
    if (promoteReq.status === 'done' && promoteReq.approval_required?.approval_id) {
      await approveById(promoteReq.approval_required.approval_id);
      const promoteDone = await cliClient.manage(
        { action: 'privacy', op: 'set_item_level', item_id: apolloId, level: LEVEL_SECRET },
        turn,
      );
      expect(promoteDone.status).toBe('done');
    }

    // Apollo must vanish immediately from search.
    const afterSecret = await runCli(['search', 'Apollo', '--json'], { client: cliClient });
    expect(afterSecret.stdout).not.toContain('14 January 2027');

    // Stop engine and reboot a fresh composed engine against the same dataDir.
    await engine.stop();
    const rebootPort = await getFreePort();
    engine = await startComposedEngine({
      dataDir,
      installBinDir: binDir,
      host: '127.0.0.1',
      port: rebootPort,
      connectors: [xConnectorInstance, whatsappConnector],
      createModels: () => createDeterministicModelRouter(),
      installSignalHandlers: false,
    });

    const rebootCli = createCliSurfaceClient({ baseUrl: engine.url, token: cliToken });
    const statusAfter = JSON.parse(
      (await runCli(['status', '--json'], { client: rebootCli })).stdout,
    ) as { sources: Array<{ source: string; part: string }> };
    const sourceParts = statusAfter.sources.map((s) => `${s.source}:${s.part}`).sort();
    expect(sourceParts).toEqual(
      [
        `${whatsappConnector.descriptor.sourceId}:messages`,
        `${xConnectorInstance.descriptor.sourceId}:bookmarks`,
        `${xConnectorInstance.descriptor.sourceId}:posts`,
      ].sort(),
    );

    // Private WhatsApp item survives restart; Secret Apollo + GitHub token stay permanently gone; Secure MRI stays withheld.
    const canlisSearch = await runCli(['search', 'Canlis', '--json'], { client: rebootCli });
    expect(canlisSearch.stdout).toContain('8pm at Canlis');

    const apolloAfterRestart = await runCli(['search', 'Apollo', '--json'], { client: rebootCli });
    expect(apolloAfterRestart.stdout).not.toContain('14 January 2027');

    const listAfterRestart = await runCli(['list', '--json'], { client: rebootCli });
    expect(listAfterRestart.stdout).not.toContain('ghp_1234567890');
    expect(listAfterRestart.stdout).not.toContain('lumbar spine');
    expect(listAfterRestart.stdout).not.toContain('14 January 2027');
  }, 20_000);
});
