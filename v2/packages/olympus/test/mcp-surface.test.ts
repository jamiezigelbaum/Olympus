// L5b tests: local MCP SurfaceClient conformance + official MCP SDK stdio server behavior.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  SUPPORTED_PROTOCOL_VERSIONS,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { mergeLimitsOverrides } from '@olympus/memory-core';
import { afterAll, beforeAll, describe, expect, test, withTempDir } from '../../../testkit.ts';
import { runSurfaceClientConformance } from '../../memory-core/conformance/surface-client.ts';
import { ENGINE_V1_ROUTES } from '../src/engine/api-types.ts';
import { createToolTable } from '../src/surfaces/tools.ts';
import {
  ENGINE_DOWN_MESSAGE,
  createMcpServer,
  createMcpSurfaceClient,
  resolveSurfaceTokenPath,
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

async function withMcpClient<T>(
  config: McpServerConfig,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpServer = createMcpServer(config);
  const mcpClient = new Client({ name: 'test-mcp-client', version: '1.0.0' });
  await mcpServer.connect(serverTransport);
  await mcpClient.connect(clientTransport);
  try {
    return await fn(mcpClient);
  } finally {
    await mcpClient.close();
    await mcpServer.close();
  }
}

function textBlocks(res: CallToolResult): string[] {
  return res.content
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text);
}

describe('L5b local MCP server (official MIT MCP SDK)', () => {
  test('tools/list builds tool table from StatusResponse.limits (Amendment 8) and matches tools.ts verbatim', async () => {
    const customLimits = { LIST_DEFAULT_LIMIT: 7, SEARCH_DEFAULT_LIMIT: 11 } as const;
    const engine = await startFakeEngine({ limitOverrides: customLimits });
    try {
      const expectedLimits = mergeLimitsOverrides(customLimits).entries;
      const registry = { listSourceIds: () => ['synth_mail', 'synth_docs'] };
      const expectedTools = createToolTable({ limits: expectedLimits, registry });
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });

      await withMcpClient({ client: surfaceClient, registry }, async (mcpClient) => {
        const listed = (await mcpClient.listTools()).tools;
        expect(listed).toHaveLength(expectedTools.length);
        expect(listed.map((t) => t.name)).toEqual(expectedTools.map((t) => t.name));
        expect(listed.map((t) => t.description)).toEqual(expectedTools.map((t) => t.description));
        expect(listed.map((t) => t.inputSchema)).toEqual(expectedTools.map((t) => t.inputSchema));
        const listSchema = listed.find((t) => t.name === 'olympus_list')
          ?.inputSchema as unknown as {
          properties: { limit: { description: string } };
        };
        expect(listSchema.properties.limit.description).toContain('default 7');
      });
    } finally {
      await engine.close();
    }
  });

  test('reads bearer token from surface token path and sends TurnFacts only', async () => {
    await withTempDir('olympus-mcp-tok-', async (dir) => {
      const tokenPath = resolveSurfaceTokenPath(dir, 'mcp');
      await mkdir(dirname(tokenPath), { recursive: true });
      await writeFile(tokenPath, 'oly_test_mcp_token\n', 'utf8');

      const engine = await startFakeEngine();
      try {
        const surfaceClient = createMcpSurfaceClient({ baseUrl: engine.url, dataDir: dir });
        await withMcpClient({ client: surfaceClient, sessionId: 'sess-mcp-1' }, async (mcp) => {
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
          expect(body.turn.session_kind).toBe('local_mcp');
          expect(body.turn.sender_is_owner).toBe(true);
          expect(body.turn.supports_direct_send).toBe(false);
          expect('surface' in body.turn).toBe(false);
          expect('surface_token_id' in body.turn).toBe(false);
          expect('is_secure_model_agent' in body.turn).toBe(false);
        });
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
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withMcpClient({ client: surfaceClient }, async (mcp) => {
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

  test('passes verbatim read text byte for byte with length, unchanged instruction, and engine marker', async () => {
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
      await withMcpClient({ client: surfaceClient }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-sec-1'] },
        })) as CallToolResult;
        expect(res.isError).toBeUndefined();
        const blocks = textBlocks(res);
        expect(blocks.length).toBeGreaterThanOrEqual(3);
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

  test('verbatim renderer keeps ordered messages and never invents a Secure marker the engine omitted', async () => {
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
      await withMcpClient({ client: surfaceClient }, async (mcp) => {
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

  test('truncated verbatim read uses TOOL_RESULT_VERBATIM_MAX_CHARS from StatusResponse.limits', async () => {
    const engine = await startFakeEngine({
      readMode: 'truncated',
      limitOverrides: { TOOL_RESULT_VERBATIM_MAX_CHARS: 1234 },
    });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withMcpClient({ client: surfaceClient }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-priv-1'] },
        })) as CallToolResult;
        const text = textBlocks(res).join('\n');
        expect(text).toContain('1234');
        expect(text).toContain('http://localhost:41900/item/item-priv-1');
      });
    } finally {
      await engine.close();
    }
  });

  test('Ask me first shows ONLY the engine plain how-to-approve message and nothing else', async () => {
    const engine = await startFakeEngine({ includeSecure: true, mode: 'ask_me_first' });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withMcpClient({ client: surfaceClient }, async (mcp) => {
        const readRes = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-sec-1'] },
        })) as CallToolResult;
        expect(readRes.isError).toBeUndefined();
        const readBlocks = textBlocks(readRes);
        expect(readBlocks).toHaveLength(1);
        expect(readBlocks[0]!).toBe(APPROVAL_PLAIN_MSG);
        expect(readBlocks[0]!).not.toContain(SECURE_CANARY);

        const ansRes = (await mcp.callTool({
          name: 'olympus_answer',
          arguments: { question: 'Summarize the plan' },
        })) as CallToolResult;
        const ansBlocks = textBlocks(ansRes);
        expect(ansBlocks).toHaveLength(1);
        expect(ansBlocks[0]!).toBe(APPROVAL_PLAIN_MSG);
      });
    } finally {
      await engine.close();
    }
  });

  test('Amendment 9: withheld search hit shows Secure approval message and preserves item candidates', async () => {
    const engine = await startFakeEngine({ withheldSearchHit: true, itemCandidate: true });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withMcpClient({ client: surfaceClient }, async (mcp) => {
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

  test('strips direct_send_handoff from engine read results before returning', async () => {
    const engine = await startFakeEngine({ readMode: 'direct_send_leak' });
    try {
      const surfaceClient = createMcpSurfaceClient({
        baseUrl: engine.url,
        token: 'oly_test_mcp_token',
      });
      await withMcpClient({ client: surfaceClient }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_read',
          arguments: { item_ids: ['item-priv-1'] },
        })) as CallToolResult;
        const text = textBlocks(res).join('\n');
        expect(text).not.toContain('direct_send_handoff');
        expect(text).not.toContain('secret-owner-chat-id');
        expect(text).not.toContain('INTERNAL_HANDOFF_TEXT');
      });
    } finally {
      await engine.close();
    }
  });

  test('engine down (HTTP 503, closed TCP port, and fresh install with missing bearer) returns ENGINE_DOWN_MESSAGE', async () => {
    const engine503 = await startFakeEngine({ return503: true });
    try {
      const client503 = createMcpSurfaceClient({
        baseUrl: engine503.url,
        token: 'oly_test_mcp_token',
      });
      const health = await client503.health();
      expect(health.reachable).toBe(false);
      expect(health.message).toBe(ENGINE_DOWN_MESSAGE);

      await withMcpClient({ client: client503 }, async (mcp) => {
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
    expect((await deadClient.health()).message).toBe(ENGINE_DOWN_MESSAGE);
    await withMcpClient({ client: deadClient }, async (mcp) => {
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
      await withMcpClient({ client: freshDead }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_list',
          arguments: {},
        })) as CallToolResult;
        expect(res.isError).toBe(true);
        expect(textBlocks(res)[0]!).toBe(ENGINE_DOWN_MESSAGE);
      });

      // When the engine IS up with no bearer token, reports missing bearer.
      const freshUp = createMcpSurfaceClient({ baseUrl: sharedEngine.url, dataDir: emptyDir });
      await withMcpClient({ client: freshUp }, async (mcp) => {
        const res = (await mcp.callTool({
          name: 'olympus_list',
          arguments: {},
        })) as CallToolResult;
        expect(res.isError).toBe(true);
        expect(textBlocks(res)[0]!).toContain('No bearer token found for mcp');
      });
    });
  });

  test('stdio MCP SDK transport negotiates protocolVersion (rejects echoing unsupported versions) and handles ping/unknown tools', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.setEncoding('utf8');

    const waitForLines = (count: number): Promise<void> =>
      new Promise((resolveWait, rejectWait) => {
        if (lines.length >= count) {
          resolveWait();
          return;
        }
        const timer = setTimeout(
          () => rejectWait(new Error(`Timed out waiting for ${count} lines`)),
          2000,
        );
        const onData = (chunk: string) => {
          for (const line of chunk.split('\n')) {
            if (line.trim()) {
              lines.push(line);
            }
          }
          if (lines.length >= count) {
            clearTimeout(timer);
            output.off('data', onData);
            resolveWait();
          }
        };
        output.on('data', onData);
      });

    const surfaceClient = createMcpSurfaceClient({
      baseUrl: sharedEngine.url,
      token: 'oly_test_mcp_token',
    });
    const handle = await startMcpStdioServer({ client: surfaceClient }, { input, output });
    try {
      const wait3 = waitForLines(3);
      // Request an unsupported protocolVersion: SDK must negotiate to a supported version, never echo '1999-01-01'.
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '1999-01-01',
            capabilities: {},
            clientInfo: { name: 'probe', version: '0.0.1' },
          },
        })}\n`,
      );
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'unknown_tool', arguments: {} },
        })}\n`,
      );

      await wait3;
      const parsed = lines.map(
        (l) =>
          JSON.parse(l) as {
            id: number;
            result?: Record<string, unknown>;
            error?: { code: number };
          },
      );
      expect(parsed).toHaveLength(3);
      expect(parsed[0]!.id).toBe(1);
      const negotiated = parsed[0]!.result?.protocolVersion as string;
      expect(negotiated).not.toBe('1999-01-01');
      expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(negotiated);
      expect(parsed[1]!.id).toBe(2);
      expect(parsed[1]!.result).toEqual({});
      expect(parsed[2]!.id).toBe(3);
      expect(parsed[2]!.error?.code).toBe(-32602);
    } finally {
      await handle.close();
      input.end();
      output.end();
    }
  });
});
