// L5b tests: local MCP SurfaceClient conformance + stdio MCP server behavior (both runtimes).
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import { DEFAULT_LIMITS } from '@olympus/memory-core';
import { runSurfaceClientConformance } from '../../memory-core/conformance/surface-client.ts';
import { ENGINE_V1_ROUTES } from '../src/engine/api-types.ts';
import { TOOL_DEFINITIONS, createToolTable } from '../src/surfaces/tools.ts';
import {
  ENGINE_DOWN_MESSAGE,
  createMcpServer,
  createMcpSurfaceClient,
  resolveSurfaceTokenPath,
  startMcpStdioServer,
  type JsonRpcResponse,
  type McpToolCallResult,
} from '../src/surfaces/mcp/index.ts';
import {
  APPROVAL_PLAIN_MSG,
  SECURE_CANARY,
  startFakeEngine,
  type FakeEngineHandle,
} from './surface-fake-engine.ts';

let sharedEngine: FakeEngineHandle;

beforeAll(async () => {
  sharedEngine = await startFakeEngine();
});

afterAll(async () => {
  await sharedEngine.close();
});

runSurfaceClientConformance(
  () => createMcpSurfaceClient({ baseUrl: sharedEngine.url, token: 'oly_test_mcp_token' }),
  'L5b MCP SurfaceClient',
);

describe('L5b local MCP server', () => {
  test('tools/list matches tools.ts verbatim (prefixed names, descriptions, and schemas)', async () => {
    const expectedTools = createToolTable({ sourceIds: ['synth_mail', 'synth_docs'] });
    const client = createMcpSurfaceClient({ baseUrl: sharedEngine.url, token: 'oly_test_mcp_token' });
    const server = createMcpServer({ client, toolTableOptions: { sourceIds: ['synth_mail', 'synth_docs'] } });

    const listResp = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const listed = (listResp?.result as { tools: Array<{ name: string; description: string; inputSchema: unknown }> }).tools;

    expect(listed).toHaveLength(TOOL_DEFINITIONS.length);
    expect(listed.map((t) => t.name)).toEqual(expectedTools.map((t) => t.name));
    expect(listed.map((t) => t.description)).toEqual(expectedTools.map((t) => t.description));
    expect(listed.map((t) => t.inputSchema)).toEqual(expectedTools.map((t) => t.inputSchema));
  });

  test('reads bearer token from surface token path and sends TurnFacts only (never surface/token/secure-agent claims)', async () => {
    await withTempDir('olympus-mcp-tok-', async (dir) => {
      const tokenPath = resolveSurfaceTokenPath(dir, 'mcp');
      await mkdir(dirname(tokenPath), { recursive: true });
      await writeFile(tokenPath, 'oly_test_mcp_token\n', 'utf8');

      const engine = await startFakeEngine();
      try {
        const client = createMcpSurfaceClient({ baseUrl: engine.url, dataDir: dir });
        const server = createMcpServer({ client, sessionId: 'sess-mcp-1' });
        const resp = await server.handleMessage({
          jsonrpc: '2.0', id: 2, method: 'tools/call',
          params: { name: 'olympus_list', arguments: { parent_item_id: 'item-priv-1', has_attachment: true, from_me: false } },
        });
        const callResult = resp?.result as McpToolCallResult;
        expect(callResult.isError).toBeUndefined();

        const req = engine.requests.at(-1)!;
        expect(req.path).toBe(ENGINE_V1_ROUTES.verbList);
        expect(req.authHeader).toBe('Bearer oly_test_mcp_token');
        const body = req.body as { input: Record<string, unknown>; turn: Record<string, unknown> };
        expect(body.input.parent_item_id).toBe('item-priv-1');
        expect(body.input.has_attachment).toBe(true);
        expect(body.input.from_me).toBe(false);
        expect(body.turn.session_kind).toBe('local_mcp');
        expect(body.turn.sender_is_owner).toBe(true);
        expect(body.turn.supports_direct_send).toBe(false);
        expect('surface' in body.turn).toBe(false);
        expect('surface_token_id' in body.turn).toBe(false);
        expect('is_secure_model_agent' in body.turn).toBe(false);
      } finally {
        await engine.close();
      }
    });
  });

  test('resumes a running verb and a running manage call via call_id', async () => {
    const engine = await startFakeEngine({
      asyncOnceRoutes: [ENGINE_V1_ROUTES.verbAnswer, ENGINE_V1_ROUTES.manage],
    });
    try {
      const client = createMcpSurfaceClient({ baseUrl: engine.url, token: 'oly_test_mcp_token' });
      const server = createMcpServer({ client });

      const firstAns = await server.handleMessage({
        jsonrpc: '2.0', id: 10, method: 'tools/call',
        params: { name: 'olympus_answer', arguments: { question: 'What happened?' } },
      });
      const firstPayload = JSON.parse((firstAns?.result as McpToolCallResult).content[0]!.text) as { status: string; call_id: string };
      expect(firstPayload.status).toBe('running');
      expect(firstPayload.call_id.length).toBeGreaterThan(0);

      const secondAns = await server.handleMessage({
        jsonrpc: '2.0', id: 11, method: 'tools/call',
        params: { name: 'olympus_answer', arguments: { question: 'What happened?', call_id: firstPayload.call_id } },
      });
      const secondPayload = JSON.parse((secondAns?.result as McpToolCallResult).content[0]!.text) as { status: string; answer: string };
      expect(secondPayload.status).toBe('done');
      expect(secondPayload.answer).toBe('Safe synthesized answer.');

      const firstMgmt = await server.handleMessage({
        jsonrpc: '2.0', id: 12, method: 'tools/call',
        params: { name: 'olympus_manage', arguments: { action: 'doctor' } },
      });
      const mgmtRunning = JSON.parse((firstMgmt?.result as McpToolCallResult).content[0]!.text) as { status: string; call_id: string };
      expect(mgmtRunning.status).toBe('running');

      const secondMgmt = await server.handleMessage({
        jsonrpc: '2.0', id: 13, method: 'tools/call',
        params: { name: 'olympus_manage', arguments: { action: 'doctor', call_id: mgmtRunning.call_id } },
      });
      const mgmtDone = JSON.parse((secondMgmt?.result as McpToolCallResult).content[0]!.text) as { status: string; action: string };
      expect(mgmtDone.status).toBe('done');
      expect(mgmtDone.action).toBe('doctor');
    } finally {
      await engine.close();
    }
  });

  test('passes verbatim read text byte for byte with length, unchanged instruction, and secure marker', async () => {
    const exactVerbatim = '  Line 1\twith\ttabs\r\nLine 2: "quotes" & \\backslashes\\ — café 🚀\n\nTrailing spaces   ';
    const engine = await startFakeEngine({
      includeSecure: true,
      mode: 'send_it',
      readMode: 'verbatim',
      verbatimText: exactVerbatim,
    });
    try {
      const client = createMcpSurfaceClient({ baseUrl: engine.url, token: 'oly_test_mcp_token' });
      const server = createMcpServer({ client });

      const resp = await server.handleMessage({
        jsonrpc: '2.0', id: 20, method: 'tools/call',
        params: { name: 'olympus_read', arguments: { item_ids: ['item-sec-1'] } },
      });
      const res = resp?.result as McpToolCallResult;
      expect(res.isError).toBeUndefined();
      expect(res.content.length).toBeGreaterThanOrEqual(3);
      expect(res.content[0]!.text).toContain('Secure, sent at your request');
      expect(res.content[1]!.text).toContain(`${exactVerbatim.length} chars`);
      expect(res.content[1]!.text).toContain('Show the following text unchanged');
      expect(res.content[1]!.text).toContain('secure: true');
      expect(res.content[1]!.text).toContain('parent=item-parent-1');
      expect(res.content[1]!.text).toContain('deck.pdf');
      // Exact byte-for-byte identity on the verbatim block.
      expect(Buffer.from(res.content[2]!.text, 'utf8').equals(Buffer.from(exactVerbatim, 'utf8'))).toBe(true);
    } finally {
      await engine.close();
    }
  });

  test('truncated verbatim read above TOOL_RESULT_VERBATIM_MAX_CHARS surfaces the exact-text link', async () => {
    const engine = await startFakeEngine({ readMode: 'truncated' });
    try {
      const client = createMcpSurfaceClient({ baseUrl: engine.url, token: 'oly_test_mcp_token' });
      const server = createMcpServer({ client });
      const resp = await server.handleMessage({
        jsonrpc: '2.0', id: 21, method: 'tools/call',
        params: { name: 'olympus_read', arguments: { item_ids: ['item-priv-1'] } },
      });
      const text = (resp?.result as McpToolCallResult).content.map((c) => c.text).join('\n');
      expect(text).toContain(String(DEFAULT_LIMITS.TOOL_RESULT_VERBATIM_MAX_CHARS));
      expect(text).toContain('http://127.0.0.1:41900/item/item-priv-1');
    } finally {
      await engine.close();
    }
  });

  test('Ask me first shows ONLY the engine plain how-to-approve message and nothing else', async () => {
    const engine = await startFakeEngine({ includeSecure: true, mode: 'ask_me_first' });
    try {
      const client = createMcpSurfaceClient({ baseUrl: engine.url, token: 'oly_test_mcp_token' });
      const server = createMcpServer({ client });

      const readResp = await server.handleMessage({
        jsonrpc: '2.0', id: 30, method: 'tools/call',
        params: { name: 'olympus_read', arguments: { item_ids: ['item-sec-1'] } },
      });
      const readRes = readResp?.result as McpToolCallResult;
      expect(readRes.isError).toBeUndefined();
      expect(readRes.content).toHaveLength(1);
      expect(readRes.content[0]!.text).toBe(APPROVAL_PLAIN_MSG);
      expect(readRes.content[0]!.text).not.toContain(SECURE_CANARY);

      const ansResp = await server.handleMessage({
        jsonrpc: '2.0', id: 31, method: 'tools/call',
        params: { name: 'olympus_answer', arguments: { question: 'Summarize the plan' } },
      });
      const ansRes = ansResp?.result as McpToolCallResult;
      expect(ansRes.content).toHaveLength(1);
      expect(ansRes.content[0]!.text).toBe(APPROVAL_PLAIN_MSG);
    } finally {
      await engine.close();
    }
  });

  test('strips direct_send_handoff from engine read results before returning', async () => {
    const engine = await startFakeEngine({ readMode: 'direct_send_leak' });
    try {
      const client = createMcpSurfaceClient({ baseUrl: engine.url, token: 'oly_test_mcp_token' });
      const server = createMcpServer({ client });
      const resp = await server.handleMessage({
        jsonrpc: '2.0', id: 32, method: 'tools/call',
        params: { name: 'olympus_read', arguments: { item_ids: ['item-priv-1'] } },
      });
      const text = (resp?.result as McpToolCallResult).content.map((c) => c.text).join('\n');
      expect(text).not.toContain('direct_send_handoff');
      expect(text).not.toContain('secret-owner-chat-id');
      expect(text).not.toContain('INTERNAL_HANDOFF_TEXT');
    } finally {
      await engine.close();
    }
  });

  test('engine down (HTTP 503 and closed TCP port) returns the single plain ENGINE_DOWN_MESSAGE', async () => {
    const engine = await startFakeEngine({ return503: true });
    try {
      const client = createMcpSurfaceClient({ baseUrl: engine.url, token: 'oly_test_mcp_token' });
      const health = await client.health();
      expect(health.reachable).toBe(false);
      expect(health.message).toBe(ENGINE_DOWN_MESSAGE);

      const server = createMcpServer({ client });
      const resp = await server.handleMessage({
        jsonrpc: '2.0', id: 40, method: 'tools/call',
        params: { name: 'olympus_list', arguments: {} },
      });
      const res = resp?.result as McpToolCallResult;
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toBe(ENGINE_DOWN_MESSAGE);
    } finally {
      await engine.close();
    }

    // Closed TCP port (real ECONNREFUSED).
    const closedUrl = engine.url;
    const deadClient = createMcpSurfaceClient({ baseUrl: closedUrl, token: 'oly_test_mcp_token' });
    expect((await deadClient.health()).message).toBe(ENGINE_DOWN_MESSAGE);
    const deadServer = createMcpServer({ client: deadClient });
    const deadResp = await deadServer.handleMessage({
      jsonrpc: '2.0', id: 41, method: 'tools/call',
      params: { name: 'olympus_read', arguments: { item_ids: ['x'] } },
    });
    const deadRes = deadResp?.result as McpToolCallResult;
    expect(deadRes.isError).toBe(true);
    expect(deadRes.content[0]!.text).toBe(ENGINE_DOWN_MESSAGE);
  });

  test('stdio JSON-RPC 2.0 transport handles initialize, ping, tools/list, and parse/unknown errors', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) if (line.trim()) lines.push(line);
    });

    const client = createMcpSurfaceClient({ baseUrl: sharedEngine.url, token: 'oly_test_mcp_token' });
    const handle = startMcpStdioServer({ client }, { input, output });
    try {
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'unknown_tool' } })}\n`);
      input.write('{bad json\n');

      await new Promise((r) => setTimeout(r, 60));
      const parsed = lines.map((l) => JSON.parse(l) as JsonRpcResponse);
      expect(parsed).toHaveLength(4);
      expect(parsed[0]!.id).toBe(1);
      expect((parsed[0]!.result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26');
      expect(parsed[1]!.id).toBe(2);
      expect(parsed[1]!.result).toEqual({});
      expect(parsed[2]!.error?.code).toBe(-32602);
      expect(parsed[3]!.error?.code).toBe(-32700);
    } finally {
      handle.close();
      input.end();
      output.end();
    }
  });
});
