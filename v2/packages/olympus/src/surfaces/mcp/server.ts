// Local MCP stdio server built on the official MIT-licensed MCP TypeScript SDK
// (Plan 5, 6, 11.8, R18, R27, R36, Amendment 8 & 9).
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type TextContent,
} from '@modelcontextprotocol/sdk/types.js';
import type {
  AnswerInput,
  ApprovalPromptRef,
  ConnectorRegistryView,
  ListInput,
  ReadInput,
  ReadResult,
  SearchHit,
  SearchInput,
  SearchResult,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';
import { ENGINE_V1_ROUTES, type ManageOperation } from '../../engine/api-types.ts';
import {
  createToolTable,
  getToolDefinition,
  type OlympusToolDefinition,
  type OlympusToolRoute,
} from '../tools.ts';
import {
  ENGINE_DOWN_MESSAGE,
  EngineApiError,
  EngineUnavailableError,
  createEngineSurfaceClient,
  findLimitValue,
  readInstallFacts,
  resolveSurfaceInstall,
  type EngineSurfaceClient,
  type EngineSurfaceClientOptions,
} from './client.ts';

const FALLBACK_APPROVAL =
  'Approval is required before Secure content can be shown. ' +
  'Approve this request in Olympus when the approval page is available.';

export type McpTextContent = TextContent;
export type McpToolCallResult = CallToolResult;

export interface McpServerConfig {
  readonly client: EngineSurfaceClient;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly sessionId?: string;
  readonly registry?: Pick<ConnectorRegistryView, 'listSourceIds'>;
  readonly tools?: readonly OlympusToolDefinition[];
}

export type McpServerChannel = Parameters<Server['connect']>[0];

export interface OlympusMcpServer {
  readonly server: Server;
  readonly sessionId: string;
  connect(channel: McpServerChannel): Promise<void>;
  close(): Promise<void>;
  listTools(): Promise<readonly OlympusToolDefinition[]>;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const textResult = (text: string, isError = false): McpToolCallResult =>
  isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };

const isContentWithheldHit = (hit: SearchHit): boolean =>
  (hit as { readonly content_withheld?: unknown }).content_withheld === true ||
  hit.omitted_reason === 'secure_withheld';

function formatVerbatimRead(
  res: ReadResult & { readonly status: 'done' },
  verbatimMaxChars: number | null,
): McpToolCallResult {
  const blocks: McpTextContent[] = [];
  const headerLines = [
    res.secure_marker ?? '',
    res.omitted_secure_count > 0 ? `Omitted Secure items: ${res.omitted_secure_count}.` : '',
    res.next_cursor ? `next_cursor: ${res.next_cursor}` : '',
    res.denied_reason ? `denied_reason: ${res.denied_reason}` : '',
  ].filter(Boolean);
  if (headerLines.length > 0) {
    blocks.push({ type: 'text', text: headerLines.join('\n') });
  }

  for (const item of res.items) {
    const label = item.title ? `${item.item_id} (${item.title})` : item.item_id;
    const attachments = item.attachments
      .map((a) => `${a.item_id}:${a.title ?? a.media_kind}`)
      .join(', ');
    const meta = [
      item.secure ? 'secure: true' : '',
      item.parent_item_id
        ? `parent=${item.parent_item_id}${item.parent_title ? ` (${item.parent_title})` : ''}`
        : '',
      attachments ? `attachments=[${attachments}]` : '',
    ]
      .filter(Boolean)
      .join(', ');
    const metaSuffix = meta ? `, ${meta}` : '';

    if (
      item.omitted_reason === 'truncated_to_link' ||
      (item.verbatim && item.text === null && item.exact_text_url)
    ) {
      const capText = verbatimMaxChars !== null ? `, exceeds ${verbatimMaxChars} chars` : '';
      const linkText = item.exact_text_url ?? '(unavailable)';
      blocks.push({
        type: 'text',
        text: `Item ${label} (${item.total_chars} chars${capText}${metaSuffix}). Exact text link: ${linkText}`,
      });
    } else if (item.verbatim && item.text !== null) {
      const link = item.exact_text_url ? ` Exact text link: ${item.exact_text_url}` : '';
      blocks.push({
        type: 'text',
        text:
          `Verbatim text (${item.text.length} chars, item ${label}${metaSuffix}). ` +
          `Show the following text unchanged.${link}`,
      });
      blocks.push({ type: 'text', text: item.text });
    } else {
      blocks.push({ type: 'text', text: JSON.stringify(item) });
    }
  }

  if (res.messages && res.messages.length > 0) {
    blocks.push({ type: 'text', text: JSON.stringify({ messages: res.messages }) });
  }
  if (res.direct_send) {
    blocks.push({ type: 'text', text: JSON.stringify({ direct_send: res.direct_send }) });
  }
  if (res.freshness) {
    blocks.push({ type: 'text', text: JSON.stringify({ freshness: res.freshness }) });
  }
  return { content: blocks };
}

function formatOutcome(
  route: OlympusToolRoute,
  outcome: VerbOutcome<unknown>,
  verbatimMaxChars: number | null,
): McpToolCallResult {
  if (outcome.status === 'running') {
    return textResult(JSON.stringify(outcome));
  }
  const ref = (outcome as { readonly approval_required?: unknown }).approval_required;
  if (isRecord(ref) && typeof ref.summary === 'string') {
    const prompt = ref as unknown as ApprovalPromptRef;
    return textResult(prompt.summary.trim() || FALLBACK_APPROVAL);
  }
  if (route === ENGINE_V1_ROUTES.verbRead) {
    const readOutcome = outcome as ReadResult & { readonly status: 'done' };
    if (readOutcome.items.some((item) => item.verbatim)) {
      return formatVerbatimRead(readOutcome, verbatimMaxChars);
    }
  }
  if (route === ENGINE_V1_ROUTES.verbSearch) {
    const searchOutcome = outcome as SearchResult & { readonly status: 'done' };
    const withheld = searchOutcome.hits.filter(isContentWithheldHit);
    if (withheld.length > 0) {
      const notice = withheld
        .map((h) => `Item ${h.item_id} (${h.title ?? '(untitled)'}): Secure, needs your approval.`)
        .join('\n');
      return {
        content: [
          { type: 'text', text: notice },
          { type: 'text', text: JSON.stringify(outcome) },
        ],
      };
    }
  }
  return textResult(JSON.stringify(outcome));
}

export function createMcpSurfaceClient(
  options: Omit<EngineSurfaceClientOptions, 'surfaceKind'> = {},
): EngineSurfaceClient {
  return createEngineSurfaceClient({ ...options, surfaceKind: 'mcp' });
}

export function createMcpServer(config: McpServerConfig): OlympusMcpServer {
  const sessionId = config.sessionId ?? `mcp_${randomUUID()}`;
  const server = new Server(
    {
      name: config.serverName ?? 'olympus',
      version: config.serverVersion ?? '2.0.0-alpha.0',
    },
    { capabilities: { tools: { listChanged: false } } },
  );

  let cachedTools: readonly OlympusToolDefinition[] | null = config.tools ?? null;
  let cachedVerbatimMaxChars: number | null = null;

  async function ensureEngineState(): Promise<{
    readonly tools: readonly OlympusToolDefinition[];
    readonly verbatimMaxChars: number | null;
  }> {
    if (cachedTools !== null && cachedVerbatimMaxChars !== null) {
      return { tools: cachedTools, verbatimMaxChars: cachedVerbatimMaxChars };
    }
    const status = await config.client.status();
    cachedVerbatimMaxChars = findLimitValue(status.limits, 'TOOL_RESULT_VERBATIM_MAX_CHARS');
    if (cachedTools === null) {
      cachedTools = createToolTable({ limits: status.limits, registry: config.registry });
    }
    return { tools: cachedTools, verbatimMaxChars: cachedVerbatimMaxChars };
  }

  async function listTools(): Promise<readonly OlympusToolDefinition[]> {
    if (config.tools) {
      return config.tools;
    }
    const state = await ensureEngineState();
    return state.tools;
  }

  const makeTurn = (): TurnFacts => ({
    session_id: sessionId,
    session_kind: 'local_mcp',
    sender_is_owner: true,
    supports_direct_send: false,
    approval_channel: 'approval_page',
  });

  const dispatch: Readonly<
    Record<
      OlympusToolRoute,
      (args: Record<string, unknown>, t: TurnFacts) => Promise<VerbOutcome<unknown>>
    >
  > = {
    [ENGINE_V1_ROUTES.verbList]: (a, t) => config.client.list(a as unknown as ListInput, t),
    [ENGINE_V1_ROUTES.verbRead]: (a, t) => config.client.read(a as unknown as ReadInput, t),
    [ENGINE_V1_ROUTES.verbSearch]: (a, t) => config.client.search(a as unknown as SearchInput, t),
    [ENGINE_V1_ROUTES.verbAnswer]: (a, t) => config.client.answer(a as unknown as AnswerInput, t),
    [ENGINE_V1_ROUTES.manage]: (a, t) => {
      const { call_id: rawCid, ...op } = a;
      const cid = typeof rawCid === 'string' && rawCid.trim().length > 0 ? rawCid : undefined;
      return config.client.manage(op as unknown as ManageOperation, t, cid);
    },
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      const tools = await listTools();
      return {
        tools: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema: inputSchema as {
            type: 'object';
            properties?: Record<string, object>;
            required?: string[];
          },
        })),
      };
    } catch (err) {
      if (err instanceof EngineUnavailableError) {
        throw new McpError(ErrorCode.InternalError, ENGINE_DOWN_MESSAGE);
      }
      throw err;
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = isRecord(request.params.arguments) ? request.params.arguments : {};

    try {
      let tools: readonly OlympusToolDefinition[];
      let verbatimMaxChars = cachedVerbatimMaxChars;
      if (cachedTools !== null) {
        tools = cachedTools;
      } else {
        const state = await ensureEngineState();
        tools = state.tools;
        verbatimMaxChars = state.verbatimMaxChars;
      }

      const route = getToolDefinition(name, tools)?.route;
      if (!route) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
      }

      const outcome = await dispatch[route](args, makeTurn());
      if (
        route === ENGINE_V1_ROUTES.verbRead &&
        outcome.status === 'done' &&
        verbatimMaxChars === null &&
        (outcome as unknown as ReadResult).items.some(
          (i) => i.omitted_reason === 'truncated_to_link' || (i.verbatim && i.text === null),
        )
      ) {
        const status = await config.client.status();
        verbatimMaxChars = findLimitValue(status.limits, 'TOOL_RESULT_VERBATIM_MAX_CHARS');
        cachedVerbatimMaxChars = verbatimMaxChars;
      }
      return formatOutcome(route, outcome, verbatimMaxChars);
    } catch (err) {
      if (err instanceof McpError) {
        throw err;
      }
      if (err instanceof EngineUnavailableError) {
        return textResult(ENGINE_DOWN_MESSAGE, true);
      }
      if (err instanceof EngineApiError && err.code === 'approval_required') {
        return textResult(err.message.trim() || FALLBACK_APPROVAL);
      }
      return textResult(err instanceof Error ? err.message : 'Tool call failed', true);
    }
  });

  return {
    server,
    sessionId,
    connect: (channel: McpServerChannel) => server.connect(channel),
    close: () => server.close(),
    listTools,
  };
}

export async function startMcpStdioServer(
  config: McpServerConfig,
  io?: { readonly input?: Readable; readonly output?: Writable },
): Promise<{ readonly server: OlympusMcpServer; close(): Promise<void> }> {
  const mcpServer = createMcpServer(config);
  const stdio = new StdioServerTransport(io?.input, io?.output);
  await mcpServer.connect(stdio);
  return {
    server: mcpServer,
    close: () => mcpServer.close(),
  };
}

const isMain =
  typeof process !== 'undefined' &&
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const facts = readInstallFacts(process.platform, homedir(), process.env);
  const install = resolveSurfaceInstall({}, facts);
  await startMcpStdioServer({
    client: createMcpSurfaceClient({
      dataDir: install.dataDir,
      host: install.host,
      port: install.port,
    }),
  });
}
