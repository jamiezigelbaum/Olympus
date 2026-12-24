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
import {
  loadLimitsFromDataDir,
  parseLimitsYaml,
  type AnswerInput,
  type ConnectorRegistryView,
  type ListInput,
  type ReadInput,
  type ReadResult,
  type SearchHit,
  type SearchInput,
  type SearchResult,
  type TurnFacts,
  type VerbOutcome,
} from '@olympus/memory-core';
import { ENGINE_V1_ROUTES, type ManageOperation } from '../../engine/api-types.ts';
import { ENV_TOKEN, ENV_TOKEN_FILE } from '../../install-defaults.ts';
import {
  createToolTable,
  getToolDefinition,
  type OlympusToolDefinition,
  type OlympusToolRoute,
  type ToolTableLimits,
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

const DEFAULT_LIMITS_FALLBACK_TIMEOUT_MS = 2_500; // number-ok: bounded MCP tools/list wait before falling back to local limits.yaml

export interface McpServerConfig {
  readonly client: EngineSurfaceClient;
  readonly serverName?: string;
  readonly serverVersion?: string;
  readonly sessionId?: string;
  readonly registry?: Pick<ConnectorRegistryView, 'listSourceIds'>;
  readonly tools?: readonly OlympusToolDefinition[];
  readonly fallbackLimits?: () => Promise<ToolTableLimits>;
  readonly limitsTimeoutMs?: number;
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

function formatWithheldBreakdown(breakdown: Readonly<Record<string, number>> | undefined): string {
  if (!breakdown) return '';
  const parts = Object.entries(breakdown)
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .map(([source, count]) => `${source}: ${count}`);
  return parts.length > 0 ? ` (${parts.join(', ')})` : '';
}

function formatVerbatimRead(
  res: ReadResult & { readonly status: 'done' },
  verbatimMaxChars: number | null,
): McpToolCallResult {
  const blocks: McpTextContent[] = [];
  const withheldSuffix = formatWithheldBreakdown(res.withheld_by_source);
  const headerLines = [
    res.secure_marker ?? '',
    res.omitted_secure_count > 0
      ? `Omitted Secure items: ${res.omitted_secure_count}${withheldSuffix}.`
      : '',
    res.next_cursor ? `next_cursor: ${res.next_cursor}` : '',
    res.denied_reason ? `denied_reason: ${res.denied_reason}` : '',
  ].filter(Boolean);
  if (headerLines.length > 0) {
    blocks.push({ type: 'text', text: headerLines.join('\n') });
  }

  for (const item of res.items) {
    const isLinkOnly =
      item.omitted_reason === 'truncated_to_link' ||
      (item.verbatim && item.text === null && Boolean(item.exact_text_url));
    if (!isLinkOnly && !(item.verbatim && item.text !== null)) {
      blocks.push({ type: 'text', text: JSON.stringify(item) });
      continue;
    }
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

    if (isLinkOnly) {
      const capText = verbatimMaxChars !== null ? `, exceeds ${verbatimMaxChars} chars` : '';
      const linkText = item.exact_text_url ?? '(unavailable)';
      blocks.push({
        type: 'text',
        text: `Item ${label} (${item.total_chars} chars${capText}${metaSuffix}). Exact text link: ${linkText}`,
      });
    } else {
      const link = item.exact_text_url ? ` Exact text link: ${item.exact_text_url}` : '';
      blocks.push({
        type: 'text',
        text:
          `Verbatim text (${item.text!.length} chars, item ${label}${metaSuffix}). ` +
          `Show the following text unchanged.${link}`,
      });
      blocks.push({ type: 'text', text: item.text! });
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
  if (route === ENGINE_V1_ROUTES.manage || outcome.status === 'running') {
    return textResult(JSON.stringify(outcome));
  }
  const ref = (outcome as { readonly approval_required?: unknown }).approval_required;
  if (isRecord(ref) && typeof ref.summary === 'string') {
    return textResult(ref.summary.trim() || FALLBACK_APPROVAL);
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
        .map(
          (h) =>
            `Item ${h.item_id} (${h.title ?? '(untitled)'}): Confidential, needs your approval.`,
        )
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

export const createMcpSurfaceClient = (
  options: Omit<EngineSurfaceClientOptions, 'surfaceKind'> = {},
): EngineSurfaceClient => createEngineSurfaceClient({ ...options, surfaceKind: 'mcp' });

export function createMcpServer(config: McpServerConfig): OlympusMcpServer {
  const sessionId = config.sessionId ?? `mcp_${randomUUID()}`;
  const server = new Server(
    { name: config.serverName ?? 'olympus', version: config.serverVersion ?? '2.0.3' },
    { capabilities: { tools: { listChanged: false } } },
  );

  let cachedTools: readonly OlympusToolDefinition[] | null = config.tools ?? null;
  let cachedVerbatimMaxChars: number | null = null;

  async function fetchLiveLimitsWithBudget() {
    const req = config.client.limits();
    if (!config.fallbackLimits) return req;
    void req.catch(() => undefined);
    const timeoutMs = config.limitsTimeoutMs ?? DEFAULT_LIMITS_FALLBACK_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        req,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new EngineUnavailableError(undefined, 'Engine limits timed out')),
            timeoutMs,
          );
          if (typeof timer === 'object' && timer && 'unref' in timer) timer.unref();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async function loadLimits() {
    const res = await fetchLiveLimitsWithBudget();
    cachedVerbatimMaxChars = findLimitValue(res.limits, 'TOOL_RESULT_VERBATIM_MAX_CHARS');
    return res;
  }

  async function listTools(): Promise<readonly OlympusToolDefinition[]> {
    if (cachedTools !== null) return cachedTools;
    try {
      const live = await loadLimits();
      cachedTools = createToolTable({
        limits: live.limits,
        registry: config.registry,
        sourceIds: live.registered_sources,
      });
      return cachedTools;
    } catch (err) {
      if (!config.fallbackLimits) throw err;
      const fallback = await config.fallbackLimits();
      if (Array.isArray(fallback) && cachedVerbatimMaxChars === null) {
        try {
          cachedVerbatimMaxChars = findLimitValue(fallback, 'TOOL_RESULT_VERBATIM_MAX_CHARS');
        } catch {
          // Leave null; live limits will populate on next successful call.
        }
      }
      // Return fallback tool definitions without permanently caching them so a later call
      // picks up live engine-approved limit raises once the engine responds.
      return createToolTable({ limits: fallback, registry: config.registry });
    }
  }

  const turn: TurnFacts = {
    session_id: sessionId,
    session_kind: 'local_mcp',
    sender_is_owner: true,
    supports_direct_send: false,
    approval_channel: 'approval_page',
  };

  const runRoute = (route: OlympusToolRoute, a: Record<string, unknown>) => {
    if (route === ENGINE_V1_ROUTES.verbList) {
      return config.client.list(a as unknown as ListInput, turn);
    }
    if (route === ENGINE_V1_ROUTES.verbRead) {
      return config.client.read(a as unknown as ReadInput, turn);
    }
    if (route === ENGINE_V1_ROUTES.verbSearch) {
      return config.client.search(a as unknown as SearchInput, turn);
    }
    if (route === ENGINE_V1_ROUTES.verbAnswer) {
      return config.client.answer(a as unknown as AnswerInput, turn);
    }
    const { call_id: rawCid, ...op } = a;
    const cid = typeof rawCid === 'string' && rawCid.trim().length > 0 ? rawCid : undefined;
    return config.client.manage(op as unknown as ManageOperation, turn, cid);
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    try {
      return {
        tools: (await listTools()).map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema: inputSchema as { type: 'object'; properties?: Record<string, object> },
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
      const route = getToolDefinition(name, await listTools())?.route;
      if (!route) {
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
      }

      const outcome = await runRoute(route, args);
      if (
        route === ENGINE_V1_ROUTES.verbRead &&
        outcome.status === 'done' &&
        cachedVerbatimMaxChars === null &&
        (outcome as unknown as ReadResult).items.some(
          (i) => i.omitted_reason === 'truncated_to_link' || (i.verbatim && i.text === null),
        )
      ) {
        await loadLimits();
      }
      return formatOutcome(route, outcome, cachedVerbatimMaxChars);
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
  const server = createMcpServer(config);
  await server.connect(new StdioServerTransport(io?.input, io?.output));
  return { server, close: () => server.close() };
}

function parseMcpCliArgs(argv: readonly string[]): {
  readonly dataDir?: string;
  readonly port?: number;
  readonly tokenFile?: string;
} {
  let dataDir: string | undefined;
  let port: number | undefined;
  let tokenFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const nextVal = (): string | undefined => {
      const eq = arg.indexOf('=');
      if (eq >= 0) return arg.slice(eq + 1);
      i += 1;
      return argv[i];
    };
    if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const v = nextVal()?.trim();
      if (v) dataDir = resolve(v);
    } else if (arg === '--port' || arg.startsWith('--port=')) {
      const v = nextVal()?.trim();
      if (v && /^\d+$/.test(v)) port = Number(v);
    } else if (arg === '--token-file' || arg.startsWith('--token-file=')) {
      const v = nextVal()?.trim();
      if (v) tokenFile = resolve(v);
    }
  }
  return {
    ...(dataDir ? { dataDir } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(tokenFile ? { tokenFile } : {}),
  };
}

if (
  typeof process !== 'undefined' &&
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  const cliArgs = parseMcpCliArgs(process.argv.slice(2));
  const facts = readInstallFacts(process.platform, homedir(), process.env);
  const envToken = facts.env[ENV_TOKEN]?.trim() || undefined;
  const envTokenFile = facts.env[ENV_TOKEN_FILE]?.trim()
    ? resolve(facts.env[ENV_TOKEN_FILE]!.trim())
    : undefined;
  const tokenFile = cliArgs.tokenFile ?? envTokenFile;
  const install = resolveSurfaceInstall({ dataDir: cliArgs.dataDir, port: cliArgs.port }, facts);
  const clientOpts = cliArgs.tokenFile
    ? { host: install.host, port: install.port, tokenFile: cliArgs.tokenFile }
    : envTokenFile
      ? { host: install.host, port: install.port, tokenFile: envTokenFile }
      : envToken
        ? { host: install.host, port: install.port, token: envToken }
        : install;
  await startMcpStdioServer({
    client: createMcpSurfaceClient(clientOpts),
    fallbackLimits: async () => {
      try {
        return (await loadLimitsFromDataDir(install.dataDir)).entries;
      } catch {
        return parseLimitsYaml('').entries;
      }
    },
  });
}
