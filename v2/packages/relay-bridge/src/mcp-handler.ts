// Remote Streamable-HTTP MCP & OAuth request router for @olympus/relay-bridge.
// Pure /v1 HTTP surface (Rule 2): never imports Store or SQLite directly.

import { randomUUID } from 'node:crypto';
import type {
  AnswerInput,
  ListInput,
  ReadInput,
  SearchInput,
  TurnFacts,
  VerbOutcome,
} from '@olympus/memory-core';
import type { ManageOperation } from '@olympus/olympus/api-types';
import type { EngineSurfaceClient } from '@olympus/olympus/mcp-client';
import { createToolTable, type OlympusToolDefinition } from '@olympus/olympus/tools';
import type { RelayOAuthStore } from './oauth.ts';
import { AUTHENTICATED_RESPONSE_HEADER, SURFACE_RESPONSE_HEADER } from './protocol.ts';

const SUPPORTED_MCP_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

export interface RelayHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: Uint8Array;
}

export interface RelayHttpResponse {
  readonly status: number;
  readonly headers: Array<[string, string]>;
  readonly body: Uint8Array;
}

export interface RemoteMcpHandlerOptions {
  readonly client: EngineSurfaceClient;
  readonly oauth: RelayOAuthStore;
  readonly tools?: readonly OlympusToolDefinition[];
  readonly serverVersion?: string;
  readonly onTokensChanged?: () => void;
}

function headerOf(headers: ReadonlyArray<readonly [string, string]>, name: string): string | null {
  const lower = name.toLowerCase();
  for (const [k, v] of headers) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

function jsonResp(
  status: number,
  body: unknown,
  extraHeaders: Array<[string, string]> = [],
): RelayHttpResponse {
  return {
    status,
    headers: [['content-type', 'application/json'], ['cache-control', 'no-store'], ...extraHeaders],
    body: Buffer.from(JSON.stringify(body), 'utf8'),
  };
}

function formatOutcome(outcome: VerbOutcome<unknown>): {
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>;
  readonly isError?: boolean;
} {
  if (outcome.status === 'running') {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ status: 'running', call_id: outcome.call_id }),
        },
      ],
    };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(outcome) }],
  };
}

function parseFormOrJson(headers: ReadonlyArray<readonly [string, string]>, body: Uint8Array) {
  const text = Buffer.from(body).toString('utf8');
  const ct = (headerOf(headers, 'content-type') ?? '').toLowerCase();
  if (ct.includes('application/json')) {
    try {
      return JSON.parse(text) as Record<string, string>;
    } catch {
      return {};
    }
  }
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

const FILTER_KEYS = new Set([
  'source',
  'account_id',
  'conversation_id',
  'conversation_query',
  'folder',
  'person',
  'author',
  'from_me',
  'parent_item_id',
  'has_attachment',
  'media_kind',
  'date_field',
  'after',
  'before',
]);

const READ_ONLY_TOOLS = new Set([
  'olympus_list',
  'olympus_read',
  'olympus_search',
  'olympus_answer',
]);

function stripNullish(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.filter((v) => v !== null && v !== undefined).map(stripNullish);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      out[k] = stripNullish(v);
    }
    return out;
  }
  return value;
}

const LIST_EXTRA_KEYS = new Set(['kind', 'group_by', 'sort', 'limit', 'cursor', 'call_id']);
const SEARCH_ALLOWED_KEYS = new Set(['query', 'filter', 'sort', 'limit', 'cursor', 'call_id']);
const READ_ALLOWED_KEYS = new Set([
  'item_ids',
  'conversation_id',
  'last_n',
  'filter',
  'order',
  'cursor',
  'span',
  'send_to_owner',
  'call_id',
]);
const ANSWER_ALLOWED_KEYS = new Set(['question', 'filter', 'limit', 'call_id']);

function pickKeys(
  rec: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (allowed.has(k)) out[k] = v;
  }
  return out;
}

function normalizeFilterHostArgs(
  raw: Record<string, unknown>,
  allowedKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  const cleaned = stripNullish(raw) as Record<string, unknown>;
  const filter: Record<string, unknown> =
    cleaned.filter && typeof cleaned.filter === 'object' && !Array.isArray(cleaned.filter)
      ? pickKeys(cleaned.filter as Record<string, unknown>, FILTER_KEYS)
      : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cleaned)) {
    if (k === 'filter') continue;
    if (k === 'sources') {
      if (filter.source === undefined) filter.source = v;
      continue;
    }
    if (FILTER_KEYS.has(k)) {
      if (filter[k] === undefined) filter[k] = v;
      continue;
    }
    if (!allowedKeys || allowedKeys.has(k)) out[k] = v;
  }
  if (Object.keys(filter).length > 0) out.filter = filter;
  return out;
}

function normalizeListArgs(raw: Record<string, unknown>): Record<string, unknown> {
  const cleaned = stripNullish(raw) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (cleaned.filter && typeof cleaned.filter === 'object' && !Array.isArray(cleaned.filter)) {
    for (const [k, v] of Object.entries(cleaned.filter as Record<string, unknown>)) {
      const mapped = k === 'sources' ? 'source' : k;
      if (FILTER_KEYS.has(mapped)) out[mapped] = v;
    }
  }
  for (const [k, v] of Object.entries(cleaned)) {
    if (k === 'filter') continue;
    const mapped = k === 'sources' ? 'source' : k;
    if (FILTER_KEYS.has(mapped) || LIST_EXTRA_KEYS.has(mapped)) out[mapped] = v;
  }
  return out;
}

export function createRemoteMcpHandler(options: RemoteMcpHandlerOptions) {
  let cachedTools: readonly OlympusToolDefinition[] | null = options.tools ?? null;

  async function resolveTools(): Promise<readonly OlympusToolDefinition[]> {
    if (cachedTools) return cachedTools;
    const lims = await options.client.limits();
    let sourceIds: string[] = [];
    try {
      const statusOut = await options.client.manage(
        { action: 'status' },
        {
          turn_id: `relay-init-${randomUUID()}`,
          session_id: 'relay:init',
          session_kind: 'owner_dm',
          sender_is_owner: true,
          supports_direct_send: false,
          approval_channel: 'approval_page',
          scheduled_job: null,
        },
      );
      if (statusOut.status === 'done' && statusOut.data && typeof statusOut.data === 'object') {
        const data = statusOut.data as {
          readonly sources?: ReadonlyArray<{ readonly source?: string }>;
          readonly available_connectors?: ReadonlyArray<{ readonly source_id?: string }>;
        };
        const ids = new Set<string>();
        for (const s of data.sources ?? []) {
          if (typeof s.source === 'string' && s.source) ids.add(s.source);
        }
        for (const c of data.available_connectors ?? []) {
          if (typeof c.source_id === 'string' && c.source_id) ids.add(c.source_id);
        }
        sourceIds = [...ids].sort();
      }
    } catch {
      // Fall back to limits-only table if status is unavailable at startup.
    }
    cachedTools = createToolTable({
      limits: lims.limits,
      ...(sourceIds.length > 0 ? { registry: { listSourceIds: () => sourceIds } } : {}),
    });
    return cachedTools;
  }

  return async function handleRelayHttpRequest(req: RelayHttpRequest): Promise<RelayHttpResponse> {
    const urlPath = req.path.split('?')[0] ?? req.path;

    if (urlPath === '/healthz') {
      return jsonResp(200, { status: 'ok', bridge: 'olympus-v2' });
    }

    if (urlPath === '/connect/token' && req.method === 'POST') {
      const form = parseFormOrJson(req.headers, req.body);
      const grantType = form.grant_type ?? '';
      if (grantType === 'authorization_code') {
        const res = options.oauth.exchangeAuthCode({
          code: form.code ?? '',
          clientId: form.client_id ?? '',
          redirectUri: form.redirect_uri ?? '',
          codeVerifier: form.code_verifier ?? '',
        });
        if (!res) return jsonResp(400, { error: 'invalid_grant' });
        options.onTokensChanged?.();
        return jsonResp(200, {
          access_token: res.access_token,
          refresh_token: res.refresh_token,
          token_type: res.token_type,
          expires_in: res.expires_in,
        });
      }
      if (grantType === 'refresh_token') {
        const res = options.oauth.refreshAccessToken({
          refreshToken: form.refresh_token ?? '',
          clientId: form.client_id || undefined,
        });
        if (!res) return jsonResp(400, { error: 'invalid_grant' });
        options.onTokensChanged?.();
        return jsonResp(200, {
          access_token: res.access_token,
          refresh_token: res.refresh_token,
          token_type: res.token_type,
          expires_in: res.expires_in,
        });
      }
      return jsonResp(400, { error: 'unsupported_grant_type' });
    }

    if (urlPath === '/connect/revoke' && req.method === 'POST') {
      const form = parseFormOrJson(req.headers, req.body);
      if (form.token) {
        options.oauth.revokeToken(form.token);
        options.onTokensChanged?.();
      }
      return jsonResp(200, { ok: true });
    }

    if (urlPath !== '/mcp') {
      return jsonResp(404, { error: 'not_found' });
    }
    if (req.method !== 'POST' && req.method !== 'DELETE') {
      return { status: 405, headers: [['allow', 'POST, DELETE']], body: new Uint8Array(0) };
    }

    const authHeader = headerOf(req.headers, 'authorization') ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const verified = bearer ? options.oauth.verifyAccessToken(bearer) : null;
    if (!verified) {
      return jsonResp(401, { error: 'unauthorized', message: 'Valid Bearer token required.' }, [
        ['www-authenticate', 'Bearer realm="olympus"'],
      ]);
    }
    const authHeaders: Array<[string, string]> = [
      [AUTHENTICATED_RESPONSE_HEADER, '1'],
      [SURFACE_RESPONSE_HEADER, verified.surface],
    ];
    if (req.method === 'DELETE') {
      return { status: 204, headers: authHeaders, body: new Uint8Array(0) };
    }

    let msg: { id?: string | number; method?: string; params?: Record<string, unknown> };
    try {
      msg = JSON.parse(Buffer.from(req.body).toString('utf8'));
    } catch {
      return jsonResp(
        200,
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        authHeaders,
      );
    }

    if (msg.id === undefined) {
      return { status: 202, headers: authHeaders, body: new Uint8Array(0) };
    }

    if (msg.method === 'initialize') {
      const reqVer =
        typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '';
      const protocolVersion = SUPPORTED_MCP_VERSIONS.includes(
        reqVer as (typeof SUPPORTED_MCP_VERSIONS)[number],
      )
        ? reqVer
        : SUPPORTED_MCP_VERSIONS[0];
      return jsonResp(
        200,
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: 'olympus',
              version: options.serverVersion ?? '2.0.0-alpha.0',
            },
          },
        },
        authHeaders,
      );
    }

    if (msg.method === 'ping') {
      return jsonResp(200, { jsonrpc: '2.0', id: msg.id, result: {} }, authHeaders);
    }

    if (msg.method === 'resources/list') {
      return jsonResp(200, { jsonrpc: '2.0', id: msg.id, result: { resources: [] } }, authHeaders);
    }

    if (msg.method === 'resources/templates/list') {
      return jsonResp(
        200,
        { jsonrpc: '2.0', id: msg.id, result: { resourceTemplates: [] } },
        authHeaders,
      );
    }

    if (msg.method === 'tools/list') {
      const tools = await resolveTools();
      return jsonResp(
        200,
        {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              ...(READ_ONLY_TOOLS.has(t.name)
                ? {
                    annotations: {
                      readOnlyHint: true,
                      destructiveHint: false,
                      openWorldHint: false,
                    },
                  }
                : {}),
            })),
          },
        },
        authHeaders,
      );
    }

    if (msg.method === 'tools/call') {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      const args =
        msg.params?.arguments && typeof msg.params.arguments === 'object'
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      const turn: TurnFacts = {
        turn_id: `relay-${randomUUID()}`,
        session_id: `relay:${verified.client_id}`,
        session_kind: 'owner_dm',
        sender_is_owner: true,
        supports_direct_send: false,
        approval_channel: 'approval_page',
        scheduled_job: null,
      };
      try {
        let outcome: VerbOutcome<unknown>;
        if (name === 'olympus_list') {
          outcome = await options.client.list(
            normalizeListArgs(args) as unknown as ListInput,
            turn,
          );
        } else if (name === 'olympus_read') {
          outcome = await options.client.read(
            normalizeFilterHostArgs(args, READ_ALLOWED_KEYS) as unknown as ReadInput,
            turn,
          );
        } else if (name === 'olympus_search') {
          const rawAliased = {
            ...args,
            ...(typeof args.query !== 'string' && typeof args.question === 'string'
              ? { query: args.question }
              : typeof args.query !== 'string' && typeof args.q === 'string'
                ? { query: args.q }
                : {}),
          };
          const norm = normalizeFilterHostArgs(rawAliased, SEARCH_ALLOWED_KEYS);
          const q = typeof norm.query === 'string' ? norm.query.trim() : '';
          if (!q) {
            const listInput = normalizeListArgs({
              ...norm,
              sort: norm.sort === 'newest' ? 'newest_saved' : undefined,
            });
            outcome = await options.client.list(listInput as unknown as ListInput, turn);
          } else {
            outcome = await options.client.search(norm as unknown as SearchInput, turn);
          }
        } else if (name === 'olympus_answer' || name === 'source_answer') {
          const rawAliased = {
            ...args,
            ...(typeof args.question !== 'string' && typeof args.query === 'string'
              ? { question: args.query }
              : {}),
          };
          const norm = normalizeFilterHostArgs(rawAliased, ANSWER_ALLOWED_KEYS);
          outcome = await options.client.answer(norm as unknown as AnswerInput, turn);
        } else if (name === 'source_index_status') {
          outcome = await options.client.manage({ action: 'status' }, turn);
        } else if (name === 'olympus_manage') {
          const { call_id, ...op } = stripNullish(args) as Record<string, unknown>;
          outcome = await options.client.manage(
            op as unknown as ManageOperation,
            turn,
            typeof call_id === 'string' ? call_id : undefined,
          );
        } else {
          return jsonResp(
            200,
            {
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32601, message: `Unknown tool: ${name}` },
            },
            authHeaders,
          );
        }
        return jsonResp(
          200,
          { jsonrpc: '2.0', id: msg.id, result: formatOutcome(outcome) },
          authHeaders,
        );
      } catch (err) {
        return jsonResp(
          200,
          {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
              isError: true,
            },
          },
          authHeaders,
        );
      }
    }

    return jsonResp(
      200,
      {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${String(msg.method)}` },
      },
      authHeaders,
    );
  };
}
