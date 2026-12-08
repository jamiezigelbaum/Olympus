/**
 * Minimal zero-dependency MCP JSON-RPC 2.0 server (stdio and HTTP POST /mcp).
 *
 * Shared by Test 6 (Arm A / Arm B stub tool server) and Test 13 (50,000-char
 * truncation probe tool) so both speak identical MCP over stdio (Claude Code)
 * and loopback HTTP without pulling in external runtime dependencies.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface McpServerConfig {
  name: string;
  version: string;
  tools: readonly McpToolDefinition[];
  onToolCall: (name: string, args: Record<string, unknown>) => Promise<McpToolCallResult> | McpToolCallResult;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

const PROTOCOL_VERSION = '2025-03-26';

export async function handleMcpRequest(
  config: McpServerConfig,
  raw: unknown,
): Promise<JsonRpcResponse | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const req = raw as JsonRpcRequest;
  const id = req.id === undefined ? null : req.id;
  const isNotification = req.id === undefined;

  switch (req.method) {
    case 'initialize': {
      const requested = (req.params as Record<string, unknown> | undefined)?.protocolVersion;
      const protocolVersion = typeof requested === 'string' && requested.length > 0
        ? requested
        : PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: config.name, version: config.version },
        },
      };
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: config.tools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      };
    case 'tools/call': {
      const params = (req.params && typeof req.params === 'object' && !Array.isArray(req.params))
        ? (req.params as Record<string, unknown>)
        : {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const known = config.tools.some((t) => t.name === toolName);
      if (!known) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }
      const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
        ? (params.arguments as Record<string, unknown>)
        : {};
      try {
        const result = await config.onToolCall(toolName, args);
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'tool_call_failed';
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg }) }],
            isError: true,
          },
        };
      }
    }
    default:
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${String(req.method ?? '')}` },
      };
  }
}

export function startStdioMcpServer(config: McpServerConfig): void {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        process.stdout.write(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n',
        );
        return;
      }
      const resp = await handleMcpRequest(config, parsed);
      if (resp !== null) {
        process.stdout.write(JSON.stringify(resp) + '\n');
      }
    })();
  });
}

export async function startHttpMcpServer(
  config: McpServerConfig,
  port: number,
  host = '127.0.0.1',
): Promise<{ server: Server; url: string; port: number }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const urlPath = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && urlPath === '/health') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, name: config.name, tools: config.tools.length }));
      return;
    }
    if (req.method !== 'POST' || (urlPath !== '/mcp' && urlPath !== '/')) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(bodyText);
        } catch {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
          return;
        }
        const resp = await handleMcpRequest(config, parsed);
        if (resp === null) {
          res.statusCode = 202;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(resp));
      })();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return { server, url: `http://${host}:${actualPort}/mcp`, port: actualPort };
}
