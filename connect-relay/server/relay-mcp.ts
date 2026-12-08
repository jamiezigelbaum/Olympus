/**
 * The MCP answers the relay gives itself, without reaching any engine:
 *
 * - `not_connected`: a caller with no bearer token on the plugin directory's
 *   endpoint (ChatGPT before the owner connects Olympus, or a directory
 *   reviewer); on `/mcp` the relay answers the standard 401 challenge instead
 *   (relay.ts). The relay cannot tell whether
 *   Olympus is on that owner's Mac, so the dashboard tool offers Connect (with
 *   the install link beside it); every tool, the dashboard included, carries
 *   `_meta["mcp/www_authenticate"]`, which starts ChatGPT's account linking.
 *   Other tools also return an error.
 * - `mac_offline`: a routable credential for a registered install whose Mac
 *   has no live session (v1-archive:docs/design/background-agents.md, section E). The
 *   tool list is the one the credential's engine confirmed for it while
 *   online (server/surface-map.ts): ChatGPT's on the directory endpoint and
 *   for a credential mapped to ChatGPT, the remote list (the tools Claude,
 *   Grok and every other agent get) for any other credential, an unknown one
 *   included. Never guessed from the credential's form. Every tool call gets
 *   one fixed result, "Olympus is off; last seen …; try again later", with
 *   a Retry-After as a header and in the result, so an always-on agent backs
 *   off (shared/offline-result.ts); on ChatGPT's surface the dashboard tool
 *   still renders the offline dashboard. The relay cannot check the
 *   credential (only the engine can), so nothing here reveals more than
 *   "this install exists and was last seen about this long ago".
 *
 * Both list the engine's ChatGPT tool set and serve the engine's own
 * dashboard bundle, from the frozen static files in connect-relay/server/generated/
 * (captured from v1 at `v1-archive`; the relay builds separately and imports
 * nothing outside connect-relay); the remote list is frozen the same way. Tool auth follows ChatGPT's per-tool `securitySchemes`
 * (developers.openai.com/plugins/build/auth): listing the protected tools to a
 * caller with no token is what lets ChatGPT's model pick one, and that tool's
 * `mcp/www_authenticate` error is the documented trigger for linking.
 *
 * The plugin directory's endpoint (`/openai/mcp`, shared/directory-tools.ts)
 * gets the same answers from the listing submitted to OpenAI instead
 * (directory/approved.ts): its tools, narrowed to the directory allowlist, and
 * its UI resources, whatever the current engine source generates for `/mcp`.
 */
import { DEMO_GRANT_REMOTE_TOOLS, toolCallableOn, toolsForSurface, type McpSurface } from '../shared/directory-tools.ts';
import type { CredentialSurface } from '../shared/tokens.ts';
import type { AdmissionPriority } from './limits.ts';
import { appClientCopy, appResourceMeta, type McpAppClient } from '../shared/mcp-app-client.ts';
import { claudeAppTools } from '../shared/claude-app-tools.ts';
import { OFFLINE_RETRY_AFTER_SECONDS, offlineErrorBody, offlineSentence } from '../shared/offline-result.ts';
import { DASHBOARD_RESOURCE_URI, DASHBOARD_TOOL_NAME, notConnectedDashboard, offlineDashboard } from '../shared/dashboard-contract.ts';
import DASHBOARD_RESOURCE_READ from './generated/chatgpt-dashboard.json';
import PRIVATE_ANSWER_RESOURCE_READ from './generated/chatgpt-private-answer.json';
import PRIVATE_QUESTION_RESOURCE_READ from './generated/chatgpt-private-question.json';
import CHATGPT_SURFACE from './generated/chatgpt-tools.json';
import REMOTE_SURFACE from './generated/remote-tools.json';
import {
  APPROVED_DASHBOARD_CONTENTS,
  APPROVED_PRIVATE_ANSWER_CONTENTS,
  APPROVED_PRIVATE_QUESTION_CONTENTS,
  APPROVED_RESOURCES,
  APPROVED_TOOLS,
} from './directory/approved.ts';

/** Newest first; an `initialize` asking for one of these gets it back. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const NOT_CONNECTED_MESSAGE = 'Olympus is not connected to ChatGPT yet. If Olympus is on your Mac, connect it; otherwise install it first.';

/** The engine's ChatGPT tools, exactly as its tools/list declares them. */
export const CHATGPT_TOOLS = CHATGPT_SURFACE.tools;
/** The engine's remote tools (every non-ChatGPT connection), as its tools/list declares them. */
export const REMOTE_TOOLS = REMOTE_SURFACE.tools;
/** The engine's resources/list. */
export const CHATGPT_RESOURCES = CHATGPT_SURFACE.resources;
/** The engine's resources/read of ui://olympus/dashboard: the dashboard lane's real bundle. */
export const DASHBOARD_RESOURCE_CONTENTS = DASHBOARD_RESOURCE_READ.contents;
/**
 * The engine's resources/read of ui://olympus/private-answer. Served offline
 * too, so a rendered panel loads; its fetch then gets the relay's
 * `mac_offline` answer (relay.ts, `/private/<id>`).
 */
export const PRIVATE_ANSWER_RESOURCE_URI = 'ui://olympus/private-answer';
export const PRIVATE_QUESTION_RESOURCE_URI = 'ui://olympus/private-question';
export const PRIVATE_ANSWER_RESOURCE_CONTENTS = PRIVATE_ANSWER_RESOURCE_READ.contents;
/** The engine's resources/read of ui://olympus/private-question: the private question panel. */
export const PRIVATE_QUESTION_RESOURCE_CONTENTS = PRIVATE_QUESTION_RESOURCE_READ.contents;

export const DASHBOARD_TOOL = CHATGPT_TOOLS.find((tool) => tool.name === DASHBOARD_TOOL_NAME)!;
if (!DASHBOARD_TOOL) throw new Error('generated ChatGPT tool manifest has no dashboard tool');

/** What one endpoint lists and serves when the relay answers it. */
interface RelayCatalog {
  readonly tools: readonly { name: string; _meta?: unknown }[];
  readonly resources: readonly unknown[];
  readonly dashboardTool: { _meta?: unknown };
  readonly dashboard: unknown;
  readonly privateAnswer: unknown;
  readonly privateQuestion: unknown;
}

const CURRENT_CATALOG: RelayCatalog = {
  tools: CHATGPT_TOOLS,
  resources: CHATGPT_RESOURCES,
  dashboardTool: DASHBOARD_TOOL,
  dashboard: DASHBOARD_RESOURCE_CONTENTS,
  privateAnswer: PRIVATE_ANSWER_RESOURCE_CONTENTS,
  privateQuestion: PRIVATE_QUESTION_RESOURCE_CONTENTS,
};

const APPROVED_DASHBOARD_TOOL = APPROVED_TOOLS.find((tool) => tool.name === DASHBOARD_TOOL_NAME)!;
if (!APPROVED_DASHBOARD_TOOL) throw new Error('approved directory listing has no dashboard tool');

/** The submitted listing, served on the directory endpoint (directory/approved.ts). */
const APPROVED_CATALOG: RelayCatalog = {
  tools: APPROVED_TOOLS,
  resources: APPROVED_RESOURCES,
  dashboardTool: APPROVED_DASHBOARD_TOOL,
  dashboard: APPROVED_DASHBOARD_CONTENTS,
  privateAnswer: APPROVED_PRIVATE_ANSWER_CONTENTS,
  privateQuestion: APPROVED_PRIVATE_QUESTION_CONTENTS,
};

/** The listing an endpoint's relay answers come from. */
export function catalogFor(surface: McpSurface, client?: McpAppClient): RelayCatalog {
  if (surface === 'directory') return APPROVED_CATALOG;
  if (!client) return CURRENT_CATALOG;
  const contents = (items: ReadonlyArray<{ text: string; _meta: Record<string, unknown> }>) => items.map(item => ({
    ...item, text: appClientCopy(item.text, client), _meta: appResourceMeta(item._meta, client),
  }));
  return {
    ...CURRENT_CATALOG,
    tools: claudeAppTools(CHATGPT_TOOLS, client),
    dashboard: contents(DASHBOARD_RESOURCE_CONTENTS),
    privateAnswer: contents(PRIVATE_ANSWER_RESOURCE_CONTENTS),
    privateQuestion: contents(PRIVATE_QUESTION_RESOURCE_CONTENTS),
  };
}

export type RelayMcpState =
  | { state: 'not_connected'; installUrl: string; protectedResourceMetadataUrl: string }
  | {
    state: 'mac_offline';
    lastSeenAt: number | undefined;
    credentialSurface: CredentialSurface;
    /** The public /mcp URL, used for Claude's per-host sandbox domain. */
    connectorUrl?: string;
    /** A per-app demo install (relay.ts demoInstallsByClient): its remote list is the demo grant's. */
    demoInstall?: boolean;
  };

type JsonRpcId = string | number;

function rpcResult(id: JsonRpcId, result: unknown, headers: Record<string, string> = {}): Response {
  return json({ jsonrpc: '2.0', id, result }, headers);
}

function rpcError(id: JsonRpcId | null, code: number, message: string): Response {
  return json({ jsonrpc: '2.0', id, error: { code, message } });
}

function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
}

export function relayMcpResponse(input: { method: string; body: string; now: number; surface?: McpSurface } & RelayMcpState): Response {
  const surface = input.surface ?? 'default';
  const claude = input.state === 'mac_offline' && input.credentialSurface === 'claude-app' && !!input.connectorUrl;
  const catalog = catalogFor(surface, claude && input.connectorUrl ? { host: 'claude', connectorUrl: input.connectorUrl } : undefined);
  if (input.method !== 'POST') {
    // No standalone SSE stream or session to end without an engine.
    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  }
  let message: unknown;
  try {
    message = JSON.parse(input.body);
  } catch {
    return rpcError(null, -32700, 'Parse error');
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return rpcError(null, -32600, 'Invalid request');
  const { id, method, params } = message as { id?: unknown; method?: unknown; params?: unknown };
  if (typeof method !== 'string') return rpcError(null, -32600, 'Invalid request');
  // Notifications (and responses) carry no id and get no body.
  if (id === undefined) return new Response(null, { status: 202 });
  if (typeof id !== 'string' && typeof id !== 'number') return rpcError(null, -32600, 'Invalid request');
  const args = params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
  const offline = input.state === 'mac_offline' ? input : undefined;
  const notice = offline ? offlineSentence(offline.lastSeenAt, input.now) : NOT_CONNECTED_MESSAGE;
  // Offline, only confirmed App credentials get an App catalog.
  const remote = offline !== undefined && offline.credentialSurface !== 'chatgpt' && !claude && surface === 'default';

  switch (method) {
    case 'initialize': {
      const requested = typeof args.protocolVersion === 'string' ? args.protocolVersion : '';
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
        serverInfo: { name: 'olympus', version: 'relay' },
        instructions: notice,
      });
    }
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, {
        tools: remote
          ? (offline?.demoInstall ? REMOTE_TOOLS.filter((tool) => DEMO_GRANT_REMOTE_TOOLS.includes(tool.name)) : REMOTE_TOOLS)
          : toolsForSurface(catalog.tools, surface),
      });
    case 'resources/list':
      return rpcResult(id, { resources: remote ? [] : catalog.resources });
    case 'resources/templates/list':
      return rpcResult(id, { resourceTemplates: [] });
    case 'resources/read': {
      if (remote) return rpcError(id, -32002, 'Resource not found');
      // The engine advertises content-versioned URIs (`<base>?v=<12 hex>`);
      // any version, or the bare URI, reads the bundle this relay carries.
      const base = resourceBaseUri(args.uri);
      if (base === PRIVATE_ANSWER_RESOURCE_URI) return rpcResult(id, { contents: catalog.privateAnswer });
      if (base === PRIVATE_QUESTION_RESOURCE_URI) return rpcResult(id, { contents: catalog.privateQuestion });
      if (base !== DASHBOARD_RESOURCE_URI) return rpcError(id, -32002, 'Resource not found');
      return rpcResult(id, { contents: catalog.dashboard });
    }
    case 'tools/call': {
      // A tool off this surface's list is answered like any unknown name.
      if (!remote && args.name === DASHBOARD_TOOL_NAME && toolCallableOn(args.name, surface)) {
        // The page renders only from structuredContent, so the dashboard
        // result always carries it, with the tool's own UI metadata. Without
        // a token it also carries the linking challenge, so ChatGPT offers
        // Connect beside the rendered "not connected" dashboard.
        if (input.state === 'mac_offline') {
          return rpcResult(id, {
            content: [{ type: 'text', text: notice }],
            structuredContent: offlineDashboard(input.lastSeenAt, input.now),
            _meta: catalog.dashboardTool._meta,
          });
        }
        return rpcResult(id, {
          content: [{ type: 'text', text: notice }],
          structuredContent: notConnectedDashboard(input.installUrl, input.now),
          _meta: { ...(catalog.dashboardTool._meta as object | undefined), ...linkingChallenge(input.protectedResourceMetadataUrl) },
        });
      }
      if (input.state === 'mac_offline') {
        // Every tool, whatever its name: one fixed result to back off on.
        return rpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(offlineErrorBody(input.lastSeenAt, input.now), null, 2) }],
          isError: true,
        }, { 'Retry-After': String(OFFLINE_RETRY_AFTER_SECONDS) });
      }
      // Any engine tool without a token: ask ChatGPT to link the account.
      return rpcResult(id, {
        content: [{ type: 'text', text: NOT_CONNECTED_MESSAGE }],
        isError: true,
        _meta: linkingChallenge(input.protectedResourceMetadataUrl),
      });
    }
    default:
      return rpcError(id, -32601, 'Method not found');
  }
}

/** ChatGPT's documented account-linking trigger, the same for every tool. */
function linkingChallenge(protectedResourceMetadataUrl: string): { 'mcp/www_authenticate': string[] } {
  return {
    'mcp/www_authenticate': [
      `Bearer resource_metadata="${protectedResourceMetadataUrl}", error="invalid_token", error_description="Connect Olympus on your Mac to use this tool."`,
    ],
  };
}

/**
 * The JSON-RPC methods an agent sends to learn what Olympus offers, before
 * any tool runs. The engine answers them without doing any work, so they may
 * use the listing headroom (limits.ts): without it, a Mac whose slots are all
 * held by long answers refused them as busy, and the agent saw Olympus
 * connected with no tools (#1266).
 */
const LISTING_METHODS: readonly string[] = ['initialize', 'notifications/initialized', 'ping', 'tools/list', 'resources/list', 'resources/templates/list'];

/**
 * Which owner-lane slots an `/mcp` request may take (limits.ts
 * AdmissionPriority): a call of the dashboard tool may take the reserved
 * slot, so the owner can always see why their Mac is busy, and on the default
 * endpoint a listing request may also take the listing headroom. The
 * directory endpoint keeps the reviewed admission unchanged.
 */
export function mcpRequestPriority(body: string, surface: McpSurface): AdmissionPriority {
  if (body.length > 4096) return 'normal';
  let message: { method?: unknown; params?: { name?: unknown } };
  try {
    message = JSON.parse(body) as typeof message;
  } catch {
    return 'normal';
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) return 'normal';
  if (message.method === 'tools/call' && message.params?.name === DASHBOARD_TOOL_NAME) return 'dashboard';
  if (surface === 'default' && typeof message.method === 'string' && LISTING_METHODS.includes(message.method)) return 'listing';
  return 'normal';
}

/** A resource URI without its `?v=<12 hex>` content version; undefined for anything else. */
function resourceBaseUri(uri: unknown): string | undefined {
  if (typeof uri !== 'string') return undefined;
  const match = /^(ui:\/\/olympus\/[a-z-]+)(?:\?v=[0-9a-f]{12})?$/.exec(uri);
  return match?.[1];
}
