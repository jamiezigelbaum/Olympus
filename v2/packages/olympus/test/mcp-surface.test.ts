// L5b tests: local MCP SurfaceClient conformance + official MCP SDK stdio server behavior.
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ErrorCode,
  SUPPORTED_PROTOCOL_VERSIONS,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_LIMITS, mergeLimitsOverrides } from '@olympus/memory-core';
import { afterAll, beforeAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import { runSurfaceClientConformance } from '../../memory-core/conformance/surface-client.ts';
import { ENGINE_V1_ROUTES } from '../src/engine/api-types.ts';
import { createToolTable } from '../src/surfaces/tools.ts';
import {
  ENGINE_DOWN_MESSAGE,
  createMcpSurfaceClient,
  startMcpStdioServer,
  type McpServerConfig,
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

async function withStdioClient<T>(
  config: McpServerConfig,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const input = new PassThrough();
  const output = new PassThrough();
  const handle = await startMcpStdioServer(config, { input, output });
  const client = new Client({ name: 'test-mcp-client', version: '1.0.0' });
  // The transport frames JSON-RPC in either direction. Reverse the streams for the client.
  const transport = new StdioServerTransport(output, input);
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close();
    await handle.close();
    input.destroy();
    output.destroy();
  }
}

function textBlocks(res: CallToolResult): string[] {
  return res.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text);
}

describe('L5b local MCP server (official MIT MCP SDK)', () => {
  test('must-hold: tool listing uses the engine limits and shared table', async () => {
    const customLimits = {
      LIST_DEFAULT_LIMIT: DEFAULT_LIMITS.LIST_DEFAULT_LIMIT - 1,
      SEARCH_DEFAULT_LIMIT: DEFAULT_LIMITS.SEARCH_DEFAULT_LIMIT - 2,
    };
    const engine = await startFakeEngine({ limitOverrides: customLimits });
    try {
      const expectedLimits = mergeLimitsOverrides(customLimits).entries;
      const registry = { listSourceIds: () => ['synth_mail', 'synth_docs'] };
      const expectedTools = createToolTable({ limits: expectedLimits, registry });
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });

      await withStdioClient({ client: surfaceClient, registry }, async (mcpClient) => {
        const listed = (await mcpClient.listTools()).tools;
        expect(listed).toHaveLength(expectedTools.length);
        expect(listed.map((t) => t.name)).toEqual(expectedTools.map((t) => t.name));
        expect(listed.map((t) => t.description)).toEqual(expectedTools.map((t) => t.description));
        expect(listed.map((t) => t.inputSchema)).toEqual(expectedTools.map((t) => t.inputSchema));
        const listSchema = listed.find((t) => t.name === 'olympus_list')
          ?.inputSchema as unknown as {
          properties: { limit: { description: string } };
        };
        expect(listSchema.properties.limit.description).toContain(
          `default ${customLimits.LIST_DEFAULT_LIMIT}`,
        );
      });
    } finally {
      await engine.close();
    }
  });

  test('must-hold: bearer token and TurnFacts only', async () => {
    await withTempDir('olympus-mcp-tok-', async (dir) => {
      await mkdir(join(dir, 'tokens'));
      const tokenPath = join(dir, 'tokens', 'mcp.token');
      await writeFile(tokenPath, 'oly_test_mcp_token\n', 'utf8');

      const engine = await startFakeEngine();
      try {
        const surfaceClient = createMcpSurfaceClient({ baseUrl: engine.url, dataDir: dir });
        await withStdioClient({ client: surfaceClient, sessionId: 'sess-mcp-1' }, async (mcp) => {
          const callRes = (await mcp.callTool({
            name: 'olympus_list',
            arguments: { parent_item_id: 'item-priv-1', has_attachment: true, from_me: false },
          })) as CallToolResult;
          expect(callRes.isError).toBeUndefined();

          const req = engine.requests.at(-1)!;
          expect(req.path).toBe(ENGINE_V1_ROUTES.verbList);
          expect(req.authHeader).toBe('Bearer oly_test_mcp_token');
          const body = req.body as {
            input: Record<string, unknown>;
            turn: Record<string, unknown>;
          };
          expect(body.input.parent_item_id).toBe('item-priv-1');
          expect(body.input.has_attachment).toBe(true);
          expect(body.input.from_me).toBe(false);
          expect(body.turn).toEqual({
            session_id: 'sess-mcp-1',
            session_kind: 'local_mcp',
            sender_is_owner: true,
            supports_direct_send: false,
            approval_channel: 'approval_page',
          });
        });
      } finally {
        await engine.close();
      }
    });
  });

  test('must-hold: verb and manage calls resume by call_id', async () => {
    const engine = await startFakeEngine({
      asyncOnceRoutes: [ENGINE_V1_ROUTES.verbAnswer, ENGINE_V1_ROUTES.manage],
    });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withStdioClient({ client: surfaceClient }, async (mcp) => {
        const firstAns = (await mcp.callTool({
          name: 'olympus_answer',
          arguments: { question: 'What happened?' },
        })) as CallToolResult;
        const firstPayload = JSON.parse(textBlocks(firstAns)[0]!) as {
          status: string;
          call_id: string;
        };
        expect(firstPayload.status).toBe('running');
        expect(firstPayload.call_id.length).toBeGreaterThan(0);

        const secondAns = (await mcp.callTool({
          name: 'olympus_answer',
          arguments: { question: 'What happened?', call_id: firstPayload.call_id },
        })) as CallToolResult;
        const secondPayload = JSON.parse(textBlocks(secondAns)[0]!) as {
          status: string;
          answer: string;
        };
        expect(secondPayload.status).toBe('done');
        expect(secondPayload.answer).toBe('Safe synthesized answer.');

        const firstMgmt = (await mcp.callTool({
          name: 'olympus_manage',
          arguments: { action: 'doctor' },
        })) as CallToolResult;
        const mgmtRunning = JSON.parse(textBlocks(firstMgmt)[0]!) as {
          status: string;
          call_id: string;
        };
        expect(mgmtRunning.status).toBe('running');

        const secondMgmt = (await mcp.callTool({
          name: 'olympus_manage',
          arguments: { action: 'doctor', call_id: mgmtRunning.call_id },
        })) as CallToolResult;
        const mgmtDone = JSON.parse(textBlocks(secondMgmt)[0]!) as {
          status: string;
          action: string;
        };
        expect(mgmtDone.status).toBe('done');
        expect(mgmtDone.action).toBe('doctor');
      });
    } finally {
      await engine.close();
    }
  });

  test('must-hold: verbatim read preserves bytes, length and Secure marker', async () => {
    const exactVerbatim =
      '  Line 1\twith\ttabs\r\nLine 2: "quotes" & \\backslashes\\ — café 🚀\n\nTrailing spaces   ';
    const engine = await startFakeEngine({
      includeSecure: true,
      mode: 'send_it',
      readMode: 'verbatim',
      verbatimText: exactVerbatim,
    });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withStdioClient({ client: surfaceClient }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-sec-1'] },
        })) as CallToolResult;
        expect(res.isError).toBeUndefined();
        const blocks = textBlocks(res);
        expect(blocks[0]!).toBe('Secure, sent at your request');
        expect(blocks[1]!).toContain(`${exactVerbatim.length} chars`);
        expect(blocks[1]!).toContain('Show the following text unchanged');
        expect(blocks[1]!).toContain('secure: true');
        expect(blocks[1]!).toContain('parent=item-parent-1');
        expect(blocks[1]!).toContain('deck.pdf');
        expect(Buffer.from(blocks[2]!, 'utf8').equals(Buffer.from(exactVerbatim, 'utf8'))).toBe(
          true,
        );
      });
    } finally {
      await engine.close();
    }
  });

  test('must-hold: verbatim read keeps message order and engine marker choice', async () => {
    const engine = await startFakeEngine({
      includeSecure: true,
      mode: 'send_it',
      readMode: 'verbatim_with_messages',
      verbatimText: 'EXACT_VERBATIM_BODY',
      omitSecureMarker: true,
    });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_secure_agent',
      });
      await withStdioClient({ client: surfaceClient }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-sec-1'] },
        })) as CallToolResult;
        expect(res.isError).toBeUndefined();
        const blocks = textBlocks(res);
        const joined = blocks.join('\n');
        // No invented marker when the engine omitted secure_marker.
        expect(joined).not.toContain('Secure, sent at your request');
        // Exact verbatim body survives byte for byte.
        expect(blocks).toContain('EXACT_VERBATIM_BODY');
        // Ordered messages survive verbatim rendering in exact order.
        const msgBlock = blocks.find((b) => b.includes('First ordered message'));
        expect(msgBlock).toBeDefined();
        const parsed = JSON.parse(msgBlock!) as {
          messages: Array<{ item_id: string; formatted_line: string }>;
        };
        expect(parsed.messages.map((m) => m.item_id)).toEqual(['msg-1', 'msg-2']);
        expect(parsed.messages[0]!.formatted_line).toBe('[Alice] First ordered message');
        expect(parsed.messages[1]!.formatted_line).toBe('[Bob] Second ordered message');
      });
    } finally {
      await engine.close();
    }
  });

  test('must-hold: truncated read shows the engine limit and exact-text link', async () => {
    const maxChars = DEFAULT_LIMITS.TOOL_RESULT_VERBATIM_MAX_CHARS - 1;
    const engine = await startFakeEngine({
      readMode: 'truncated',
      limitOverrides: { TOOL_RESULT_VERBATIM_MAX_CHARS: maxChars },
    });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withStdioClient({ client: surfaceClient }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-priv-1'] },
        })) as CallToolResult;
        const text = textBlocks(res).join('\n');
        expect(text).toContain(String(maxChars));
        expect(text).toContain('http://localhost:41900/item/item-priv-1');
      });
    } finally {
      await engine.close();
    }
  });

  test('must-hold: held read and answer show only the approval message', async () => {
    const engine = await startFakeEngine({ includeSecure: true, mode: 'ask_me_first' });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withStdioClient({ client: surfaceClient }, async (mcp) => {
        const readRes = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-sec-1'] },
        })) as CallToolResult;
        expect(readRes.isError).toBeUndefined();
        expect(readRes.content).toEqual([{ type: 'text', text: APPROVAL_PLAIN_MSG }]);
        expect(JSON.stringify(readRes)).not.toContain(SECURE_CANARY);

        const ansRes = (await mcp.callTool({
          name: 'olympus_answer',
          arguments: { question: 'Summarize the plan' },
        })) as CallToolResult;
        expect(ansRes.isError).toBeUndefined();
        expect(ansRes.content).toEqual([{ type: 'text', text: APPROVAL_PLAIN_MSG }]);
        expect(JSON.stringify(ansRes)).not.toContain(SECURE_CANARY);
      });
    } finally {
      await engine.close();
    }
  });

  test('must-hold: withheld search preserves approval message and candidates', async () => {
    const engine = await startFakeEngine({ withheldSearchHit: true, itemCandidate: true });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withStdioClient({ client: surfaceClient }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_search',
          arguments: { query: 'quarterly' },
        })) as CallToolResult;
        const blocks = textBlocks(res);
        expect(blocks[0]!).toContain('Secure, needs your approval');
        const payload = JSON.parse(blocks[1]!) as {
          hits: Array<{ content_withheld?: boolean }>;
          candidates?: Array<{ kind: string; id: string }>;
        };
        expect(payload.hits[0]!.content_withheld).toBe(true);
        expect(payload.candidates?.[0]?.kind).toBe('item');
      });
    } finally {
      await engine.close();
    }
  });

  test('must-hold: direct-send handoff stays off stdio', async () => {
    const engine = await startFakeEngine({ readMode: 'direct_send_leak' });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withStdioClient({ client: surfaceClient }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-priv-1'] },
        })) as CallToolResult;
        expect(res.isError).toBeUndefined();
        const text = JSON.stringify(res);
        expect(text).not.toContain('direct_send_handoff');
        expect(text).not.toContain('secret-owner-chat-id');
        expect(text).not.toContain('INTERNAL_HANDOFF_TEXT');
      });
    } finally {
      await engine.close();
    }
  });

  test('must-hold: engine down has one message', async () => {
    const engine503 = await startFakeEngine({ return503: true });
    try {
      const client503 = createMcpSurfaceClient({
        baseUrl: engine503.url,
        token: 'oly_test_mcp_token',
      });
      await withStdioClient({ client: client503 }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_list',
          arguments: {},
        })) as CallToolResult;
        expect(res.isError).toBe(true);
        expect(textBlocks(res)[0]!).toBe(ENGINE_DOWN_MESSAGE);
      });
    } finally {
      await engine503.close();
    }

    // Closed TCP port with token (real ECONNREFUSED; no reserved source ID in item_ids).
    const closedUrl = engine503.url;
    const deadClient = createMcpSurfaceClient({
      baseUrl: closedUrl,
      token: 'oly_test_mcp_token',
    });
    await withStdioClient({ client: deadClient }, async (mcp) => {
      const res = (await mcp.callTool({
        name: 'olympus_read',
        arguments: { item_ids: ['item-down-1'] },
      })) as CallToolResult;
      expect(res.isError).toBe(true);
      expect(textBlocks(res)[0]!).toBe(ENGINE_DOWN_MESSAGE);
    });

    // Fresh install: NO bearer token file AND engine down must report ENGINE_DOWN_MESSAGE first.
    await withTempDir('olympus-mcp-fresh-down-', async (emptyDir) => {
      const freshDead = createMcpSurfaceClient({ baseUrl: closedUrl, dataDir: emptyDir });
      await withStdioClient({ client: freshDead }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_list',
          arguments: {},
        })) as CallToolResult;
        expect(res.isError).toBe(true);
        expect(textBlocks(res)[0]!).toBe(ENGINE_DOWN_MESSAGE);
      });

      // When the engine IS up with no bearer token, reports missing bearer.
      const freshUp = createMcpSurfaceClient({ baseUrl: sharedEngine.url, dataDir: emptyDir });
      await withStdioClient({ client: freshUp }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_list',
          arguments: {},
        })) as CallToolResult;
        expect(res.isError).toBe(true);
        expect(textBlocks(res)[0]!).toContain('No bearer token found for mcp');
      });
    });
  });

  test('must-hold: stdio negotiates, answers ping and rejects unknown tools', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createInterface({ input: output });
    const lines = reader[Symbol.asyncIterator]();
    const client = createMcpSurfaceClient({
      baseUrl: sharedEngine.url,
      token: 'oly_test_mcp_token',
    });
    const handle = await startMcpStdioServer({ client }, { input, output });
    try {
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 'init',
          method: 'initialize',
          params: {
            protocolVersion: '1999-01-01',
            capabilities: {},
            clientInfo: { name: 'probe', version: '0.0.1' },
          },
        })}\n`,
      );
      const initialized = JSON.parse((await lines.next()).value);
      expect(initialized.id).toBe('init');
      expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(initialized.result.protocolVersion);

      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'ping', method: 'ping' })}\n`);
      const pong = JSON.parse((await lines.next()).value);
      expect(pong.id).toBe('ping');
      expect(pong.result).toEqual({});

      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 'unknown',
          method: 'tools/call',
          params: { name: 'unknown_tool', arguments: {} },
        })}\n`,
      );
      const unknown = JSON.parse((await lines.next()).value);
      expect(unknown.id).toBe('unknown');
      expect(unknown.error.code).toBe(ErrorCode.InvalidParams);
    } finally {
      await handle.close();
      reader.close();
      input.destroy();
      output.destroy();
    }
  });
});
