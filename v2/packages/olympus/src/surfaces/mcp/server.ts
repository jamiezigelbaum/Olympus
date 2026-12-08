// Local MCP stdio server for Claude Code and local MCP hosts (Plan 5, 6, 11.8, R18, R27, R36).
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import {
  DEFAULT_LIMITS,
  type AnswerInput, type ApprovalPromptRef, type ListInput, type ReadInput, type ReadResult,
  type SearchInput, type SurfaceClient, type TurnFacts, type VerbOutcome,
} from '@olympus/memory-core';
import { ENGINE_V1_ROUTES, type ManageOperation } from '../../engine/api-types.ts';
import { createToolTable, getToolDefinition, type OlympusToolDefinition, type ToolTableOptions } from '../tools.ts';
import {
  ENGINE_DOWN_MESSAGE, EngineApiError, EngineUnavailableError,
  createEngineSurfaceClient, type EngineSurfaceClientOptions,
} from './client.ts';

const PROTOCOL_VERSION = '2025-03-26';
const FALLBACK_APPROVAL =
  'Approval is required before Secure content can be shown. Approve this request in Olympus when the approval page is available.';
const JSONRPC_ERR = { parse: -32700, invalidReq: -32600, noMethod: -32601, badParams: -32602 } as const; // number-ok: JSON-RPC 2.0 standard error codes

export interface McpTextContent { readonly type: 'text'; readonly text: string }
export interface McpToolCallResult { readonly content: readonly McpTextContent[]; readonly isError?: boolean }
export interface JsonRpcResponse {
  readonly jsonrpc: '2.0'; readonly id: string | number | null;
  readonly result?: unknown; readonly error?: { readonly code: number; readonly message: string };
}
export interface McpServerConfig {
  readonly client: SurfaceClient; readonly serverName?: string; readonly serverVersion?: string;
  readonly sessionId?: string; readonly tools?: readonly OlympusToolDefinition[]; readonly toolTableOptions?: ToolTableOptions;
}
export interface McpServer {
  readonly tools: readonly OlympusToolDefinition[]; readonly sessionId: string;
  handleMessage(raw: unknown): Promise<JsonRpcResponse | null>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const textResult = (text: string, isError = false): McpToolCallResult =>
  isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };

function formatVerbatimRead(res: ReadResult & { readonly status: 'done' }): McpToolCallResult {
  const blocks: McpTextContent[] = [];
  const header = [
    res.secure_marker ?? (res.items.some((i) => i.secure) ? 'Secure, sent at your request (secure: true).' : ''),
    res.omitted_secure_count > 0 ? `Omitted Secure items: ${res.omitted_secure_count}.` : '',
    res.next_cursor ? `next_cursor: ${res.next_cursor}` : '',
  ].filter(Boolean);
  if (header.length > 0) blocks.push({ type: 'text', text: header.join('\n') });

  for (const item of res.items) {
    const label = item.title ? `${item.item_id} (${item.title})` : item.item_id;
    const meta = [
      item.secure ? 'secure: true' : '',
      item.parent_item_id ? `parent=${item.parent_item_id}${item.parent_title ? ` (${item.parent_title})` : ''}` : '',
      item.attachments.length > 0 ? `attachments=[${item.attachments.map((a) => `${a.item_id}:${a.title ?? a.media_kind}`).join(', ')}]` : '',
    ].filter(Boolean).join(', ');
    const metaSuffix = meta ? `, ${meta}` : '';
    if (item.omitted_reason === 'truncated_to_link' || (item.verbatim && item.text === null && item.exact_text_url)) {
      blocks.push({ type: 'text', text: `Item ${label} (${item.total_chars} chars, exceeds ${DEFAULT_LIMITS.TOOL_RESULT_VERBATIM_MAX_CHARS} chars${metaSuffix}). Exact text link: ${item.exact_text_url ?? '(unavailable)'}` });
    } else if (item.verbatim && item.text !== null) {
      const link = item.exact_text_url ? ` Exact text link: ${item.exact_text_url}` : '';
      blocks.push({ type: 'text', text: `Verbatim text (${item.text.length} chars, item ${label}${metaSuffix}). Show the following text unchanged.${link}` });
      blocks.push({ type: 'text', text: item.text });
    } else blocks.push({ type: 'text', text: JSON.stringify(item) });
  }
  return { content: blocks };
}

function formatOutcome(route: string, outcome: VerbOutcome<unknown>): McpToolCallResult {
  if (outcome.status === 'running') return textResult(JSON.stringify(outcome));
  const ref = (outcome as { readonly approval_required?: unknown }).approval_required;
  if (isRecord(ref) && typeof ref.summary === 'string') return textResult((ref as unknown as ApprovalPromptRef).summary.trim() || FALLBACK_APPROVAL);
  if (route === ENGINE_V1_ROUTES.verbRead) {
    const readOutcome = outcome as ReadResult & { readonly status: 'done' };
    if (readOutcome.items.some((item) => item.verbatim)) return formatVerbatimRead(readOutcome);
  }
  return textResult(JSON.stringify(outcome));
}

export const createMcpSurfaceClient = (options: Omit<EngineSurfaceClientOptions, 'surfaceKind'> = {}) =>
  createEngineSurfaceClient({ ...options, surfaceKind: 'mcp' });

export function createMcpServer(config: McpServerConfig): McpServer {
  const tools = config.tools ?? createToolTable(config.toolTableOptions);
  const sessionId = config.sessionId ?? `mcp_${randomUUID()}`;
  const serverInfo = { name: config.serverName ?? 'olympus', version: config.serverVersion ?? '2.0.0-alpha.0' };
  const turn = (): TurnFacts => ({
    session_id: sessionId, session_kind: 'local_mcp', sender_is_owner: true,
    supports_direct_send: false, approval_channel: 'approval_page',
  });
  const dispatch: Record<string, (args: Record<string, unknown>, t: TurnFacts) => Promise<VerbOutcome<unknown>>> = {
    [ENGINE_V1_ROUTES.verbList]: (a, t) => config.client.list(a as unknown as ListInput, t),
    [ENGINE_V1_ROUTES.verbRead]: (a, t) => config.client.read(a as unknown as ReadInput, t),
    [ENGINE_V1_ROUTES.verbSearch]: (a, t) => config.client.search(a as unknown as SearchInput, t),
    [ENGINE_V1_ROUTES.verbAnswer]: (a, t) => config.client.answer(a as unknown as AnswerInput, t),
    [ENGINE_V1_ROUTES.manage]: (a, t) => {
      const { call_id: rawCid, ...op } = a;
      return config.client.manage(op as unknown as ManageOperation, t, typeof rawCid === 'string' && rawCid.trim() ? rawCid : undefined);
    },
  };

  async function invokeTool(tool: OlympusToolDefinition, args: Record<string, unknown>): Promise<McpToolCallResult> {
    try { return formatOutcome(tool.route, await dispatch[tool.route]!(args, turn())); }
    catch (err) {
      if (err instanceof EngineUnavailableError) return textResult(ENGINE_DOWN_MESSAGE, true);
      if (err instanceof EngineApiError && err.code === 'approval_required') return textResult(err.message.trim() || FALLBACK_APPROVAL);
      return textResult(err instanceof Error ? err.message : 'Tool call failed', true);
    }
  }

  return {
    tools, sessionId,
    async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
      if (!isRecord(raw)) return { jsonrpc: '2.0', id: null, error: { code: JSONRPC_ERR.invalidReq, message: 'Invalid Request' } };
      const id = raw.id === undefined ? null : (raw.id as string | number | null);
      if (raw.method === 'initialize') {
        const pv = isRecord(raw.params) && typeof raw.params.protocolVersion === 'string' && raw.params.protocolVersion ? raw.params.protocolVersion : PROTOCOL_VERSION;
        return { jsonrpc: '2.0', id, result: { protocolVersion: pv, capabilities: { tools: { listChanged: false } }, serverInfo } };
      }
      if (raw.method === 'notifications/initialized' || raw.method === 'notifications/cancelled') return null;
      if (raw.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (raw.method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } };
      }
      if (raw.method === 'tools/call') {
        const params = isRecord(raw.params) ? raw.params : {};
        const name = typeof params.name === 'string' ? params.name : '';
        const tool = getToolDefinition(name, tools);
        if (!tool) return { jsonrpc: '2.0', id, error: { code: JSONRPC_ERR.badParams, message: `Unknown tool: ${name}` } };
        return { jsonrpc: '2.0', id, result: await invokeTool(tool, isRecord(params.arguments) ? params.arguments : {}) };
      }
      return raw.id === undefined ? null : { jsonrpc: '2.0', id, error: { code: JSONRPC_ERR.noMethod, message: `Method not found: ${String(raw.method ?? '')}` } };
    },
  };
}

export function startMcpStdioServer(
  config: McpServerConfig,
  io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream } = { input: process.stdin, output: process.stdout },
): { readonly server: McpServer; close(): void } {
  const server = createMcpServer(config);
  const rl = createInterface({ input: io.input, crlfDelay: Infinity });
  let pending = Promise.resolve();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    pending = pending.then(async () => {
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch {
        io.output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: JSONRPC_ERR.parse, message: 'Parse error' } })}\n`);
        return;
      }
      const resp = await server.handleMessage(parsed);
      if (resp !== null) io.output.write(`${JSON.stringify(resp)}\n`);
    });
  });
  return { server, close: () => rl.close() };
}

const isMain = typeof process !== 'undefined' && process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname);
if (isMain) startMcpStdioServer({ client: createMcpSurfaceClient() });
