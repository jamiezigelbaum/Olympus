// Real loopback HTTP fake engine speaking `api-types.ts` for L5b MCP and CLI surface tests.
// Validates bearer auth and TurnFacts hygiene (freeze review C) on every request.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type {
  AnswerResult, ListResult, ReadResult, SearchResult, TurnFacts, VerbOutcome,
} from '@olympus/memory-core';
import {
  ENGINE_V1_ROUTES,
  type DecideApprovalResponse, type EngineReadResult, type HealthResponse, type IngestRequest,
  type IngestResponse, type ManageOperation, type ManageResult, type StatusResponse,
} from '../src/engine/api-types.ts';

export const SECURE_CANARY = 'TOP_SECRET_CANARY_98765_DO_NOT_PRINT_IN_CLI';
export const APPROVAL_PLAIN_MSG =
  'Approval needed to show Secure item "Quarterly Plan". Open Olympus Home -> Needs you (available in Milestone 4) to approve.';

const FORBIDDEN_TURN_FIELDS = ['surface', 'surface_token_id', 'is_secure_model_agent', 'unlock_session_id'] as const;

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly authHeader: string | undefined;
  readonly body: unknown;
}

export interface FakeEngineOptions {
  readonly validTokens?: readonly string[];
  readonly mode?: 'send_it' | 'ask_me_first';
  readonly includeSecure?: boolean;
  readonly readMode?: 'normal' | 'verbatim' | 'truncated' | 'messages' | 'direct_send_leak';
  readonly verbatimText?: string;
  readonly asyncOnceRoutes?: readonly string[];
  readonly return503?: boolean;
}

export interface FakeEngineHandle {
  readonly url: string;
  readonly port: number;
  readonly requests: RecordedRequest[];
  readonly options: FakeEngineOptions;
  close(): Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

function hasForbiddenTurnField(turn: unknown): string | null {
  if (!turn || typeof turn !== 'object' || Array.isArray(turn)) return 'turn must be an object';
  for (const field of FORBIDDEN_TURN_FIELDS) {
    if (field in (turn as Record<string, unknown>)) return `forbidden turn field: ${field}`;
  }
  return null;
}

function isNonOwner(turn: TurnFacts): boolean {
  return !turn.sender_is_owner || turn.session_kind === 'group' || turn.session_kind === 'channel';
}

export async function startFakeEngine(initialOptions: FakeEngineOptions = {}): Promise<FakeEngineHandle> {
  const options: FakeEngineOptions = {
    validTokens: ['oly_test_mcp_token', 'oly_test_cli_token'],
    mode: 'send_it',
    includeSecure: false,
    readMode: 'normal',
    ...initialOptions,
  };
  const requests: RecordedRequest[] = [];
  const pendingCalls = new Map<string, number>();

  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const method = (req.method ?? 'GET').toUpperCase();
      const raw = await readBody(req);
      const body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
      requests.push({ method, path, authHeader, body });

      if (options.return503) {
        return json(res, 503, { ok: false, error: { code: 'engine_unavailable', message: 'starting' } });
      }
      if (method === 'GET' && path === ENGINE_V1_ROUTES.health) {
        const health: HealthResponse = {
          status: 'ok', ready_for_reads: true, engine_version: '2.0.0-test',
          uptime_ms: 42, pid: process.pid, started_at: 1_700_000_000_000,
        };
        return json(res, 200, health);
      }

      const token = authHeader?.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : '';
      if (!(options.validTokens ?? []).includes(token)) {
        return json(res, 401, { ok: false, error: { code: 'unauthorized', message: 'Invalid token' } });
      }

      if (path.startsWith('/v1/unlock')) {
        return json(res, 403, { ok: false, error: { code: 'forbidden', message: 'Unlock endpoint not allowed' } });
      }

      if (method === 'GET' && path === ENGINE_V1_ROUTES.status) {
        const status: StatusResponse = {
          engine_version: '2.0.0-test', uptime_ms: 100, summary_line: 'All sources healthy',
          sources: [{
            account_id: 'acc-1', source: 'synth_mail', part: 'inbox', display_name: 'Synthetic Mail',
            status: 'active', last_success_at: 1_700_000_000_000, item_count: 12,
            pending_extract: 0, pending_judge: 0, parked_failures: 0,
          }],
          needs_you: [],
          in_progress: { extracting: 0, judging: 0, embedding: 0, downloading_models: 0, estimated_remaining_ms: null },
          spending: [], models: [], limits: [],
        };
        return json(res, 200, status);
      }

      if (method === 'POST' && path === ENGINE_V1_ROUTES.ingest) {
        const ingest = body as unknown as IngestRequest;
        const count = ingest.batch.items.length;
        const resp: IngestResponse = { accepted: count, created: count, updated: 0, rejected: 0 };
        return json(res, 200, resp);
      }

      if (method === 'POST' && /^\/v1\/approvals\/[^/]+\/decide$/.test(path)) {
        const approvalId = decodeURIComponent(path.split('/')[3]!);
        const decision = body.decision === 'approve' ? 'approved' : 'denied';
        const resp: DecideApprovalResponse = {
          approval: {
            approval_id: approvalId, kind: 'send_secure', status: decision, request_hash: 'h1',
            caller_label: 'test', summary: 'test', metadata: {}, created_at: 1, expires_at: 2, decided_at: 2,
          },
        };
        return json(res, 200, resp);
      }

      const turnErr = hasForbiddenTurnField(body.turn);
      if (turnErr) return json(res, 400, { ok: false, error: { code: 'bad_request', message: turnErr } });
      const turn = body.turn as TurnFacts;

      const callId =
        path === ENGINE_V1_ROUTES.manage
          ? (typeof body.call_id === 'string' ? body.call_id : undefined)
          : (typeof (body.input as Record<string, unknown> | undefined)?.call_id === 'string'
              ? ((body.input as Record<string, unknown>).call_id as string)
              : undefined);

      if ((options.asyncOnceRoutes ?? []).includes(path)) {
        if (!callId) {
          const newId = `call_${path.replace(/\W+/g, '_')}_${pendingCalls.size + 1}`;
          pendingCalls.set(newId, 1);
          return json(res, 200, { status: 'running', call_id: newId, stage: 'working', message: 'Still working' });
        }
        if (!pendingCalls.has(callId)) {
          return json(res, 404, { ok: false, error: { code: 'not_found', message: `Unknown call_id ${callId}` } });
        }
      }

      if (method === 'POST' && path === ENGINE_V1_ROUTES.verbList) {
        const denied = isNonOwner(turn);
        const listRes: VerbOutcome<ListResult> = {
          status: 'done', kind: 'items', total_matching: denied ? 0 : (options.includeSecure ? 2 : 1), next_cursor: null,
          items: denied ? [] : [
            {
              item_id: 'item-priv-1', source: 'synth_mail', part: 'inbox', account_id: 'acc-1',
              media_kind: 'email', message_kind: 'message', title: 'Public Note',
              parent_item_id: null, parent_title: null, attachment_count: 1,
              sender: null, conversation_id: null, conversation_title: null, folder_names: ['Inbox'],
              canonical_url: null, authored_at: 1_700_000_000_000, saved_at: 1_700_000_000_000,
              saved_at_estimated: false, secure: false, tier_source: 'judge', extract_status: 'ready',
              preview: 'Safe private preview',
            },
            ...(options.includeSecure ? [{
              item_id: 'item-sec-1', source: 'synth_mail', part: 'inbox', account_id: 'acc-1',
              media_kind: 'email' as const, message_kind: 'message' as const, title: 'Quarterly Plan',
              parent_item_id: 'item-priv-1', parent_title: 'Public Note', attachment_count: 0,
              sender: null, conversation_id: null, conversation_title: null, folder_names: ['Finance'],
              canonical_url: null, authored_at: 1_700_000_001_000, saved_at: 1_700_000_001_000,
              saved_at_estimated: false, secure: true, tier_source: 'judge' as const, extract_status: 'ready' as const,
              preview: SECURE_CANARY,
            }] : []),
          ],
        };
        return json(res, 200, listRes);
      }

      if (method === 'POST' && path === ENGINE_V1_ROUTES.verbRead) {
        if (options.mode === 'ask_me_first' && options.includeSecure) {
          const held: VerbOutcome<EngineReadResult> = {
            status: 'done',
            items: [{
              item_id: 'item-sec-1', source: 'synth_docs', part: 'main', media_kind: 'document',
              title: 'Quarterly Plan', parent_item_id: null, parent_title: null, attachments: [],
              sender: null, authored_at: 1_700_000_001_000, saved_at: 1_700_000_001_000,
              canonical_url: null, secure: true, verbatim: true, text: null, start_char: 0, end_char: 0,
              total_chars: 120, heading: null, omitted_reason: 'secure_withheld',
            }],
            omitted_secure_count: 1,
            approval_required: {
              approval_id: 'apr-1', approval_url: 'http://127.0.0.1:41900/approve/apr-1',
              expires_at: 1_700_000_600_000, summary: APPROVAL_PLAIN_MSG,
            },
          };
          return json(res, 200, held);
        }

        const isVerbatim = options.readMode === 'verbatim' || options.readMode === 'truncated';
        const isTruncated = options.readMode === 'truncated';
        const rawText = options.verbatimText ?? (options.includeSecure ? SECURE_CANARY : 'Exact private body text.');
        const readRes: VerbOutcome<EngineReadResult> = {
          status: 'done',
          items: options.readMode === 'messages' ? [] : [{
            item_id: options.includeSecure ? 'item-sec-1' : 'item-priv-1',
            source: 'synth_docs', part: 'main', media_kind: 'document',
            title: options.includeSecure ? 'Quarterly Plan' : 'Public Note',
            parent_item_id: 'item-parent-1', parent_title: 'Parent Email',
            attachments: [{ item_id: 'att-1', title: 'deck.pdf', media_kind: 'document', extract_status: 'ready', secure: false }],
            sender: null, authored_at: 1_700_000_001_000, saved_at: 1_700_000_001_000,
            canonical_url: null, secure: Boolean(options.includeSecure), verbatim: isVerbatim,
            text: isTruncated ? null : rawText,
            start_char: 0, end_char: isTruncated ? 0 : rawText.length,
            total_chars: isTruncated ? 60_000 : rawText.length, heading: null,
            ...(isTruncated ? { omitted_reason: 'truncated_to_link', exact_text_url: 'http://127.0.0.1:41900/item/item-priv-1' } : {}),
          }],
          ...(options.readMode === 'messages' ? {
            messages: [
              {
                item_id: 'msg-1', timestamp_ms: 1_700_000_000_000,
                sender: { person_id: 'p1', identity_id: 'id1', is_from_me: false, display_name: 'Alice', name_source: 'contact' },
                message_kind: 'message', formatted_line: '[Alice] Hello world', text: 'Hello world', secure: false,
              },
              ...(options.includeSecure ? [{
                item_id: 'msg-sec-2', timestamp_ms: 1_700_000_001_000,
                sender: { person_id: 'p2', identity_id: 'id2', is_from_me: false, display_name: 'Bob', name_source: 'contact' as const },
                message_kind: 'message' as const, formatted_line: `[Bob] ${SECURE_CANARY}`, text: SECURE_CANARY, secure: true,
              }] : []),
            ],
            next_cursor: 'cur-2',
          } : {}),
          ...(options.includeSecure ? { secure_marker: 'Secure, sent at your request' } : {}),
          omitted_secure_count: 0,
          ...(options.readMode === 'direct_send_leak' ? {
            direct_send_handoff: {
              delivery_id: 'del-1', owner_target: 'secret-owner-chat-id', mode: 'inline_parts',
              parts: [{ index: 1, total: 1, text: 'INTERNAL_HANDOFF_TEXT' }],
              receipt: { sent: true, chars: 21, parts: 1 },
            },
          } : {}),
        };
        return json(res, 200, readRes);
      }

      if (method === 'POST' && path === ENGINE_V1_ROUTES.verbSearch) {
        const denied = isNonOwner(turn);
        const searchRes: VerbOutcome<SearchResult> = {
          status: 'done', total_matching: denied ? 0 : 1, pool_capped: false,
          facets: { by_source: [], by_year: [], by_person: [] },
          hits: denied ? [] : [{
            item_id: options.includeSecure ? 'item-sec-1' : 'item-priv-1', chunk_id: 'c1', score: 0.9,
            source: 'synth_mail', part: 'inbox', media_kind: 'email',
            title: options.includeSecure ? 'Quarterly Plan' : 'Public Note',
            parent_item_id: null, parent_title: null, attachment_count: 0,
            sender: null, conversation_id: null, conversation_title: null,
            authored_at: 1_700_000_000_000, saved_at: 1_700_000_000_000, canonical_url: null,
            secure: Boolean(options.includeSecure),
            snippet: options.includeSecure ? SECURE_CANARY : 'Safe snippet match',
            span: { item_id: 'item-priv-1', start_char: 0, end_char: 10 }, heading: null,
            replies_to: options.includeSecure ? [{
              direction: 'parent', item_id: 'item-sec-parent', title: 'Parent Thread',
              sender: null, authored_at: 1_700_000_000_000, secure: true, snippet: SECURE_CANARY,
            }] : [],
          }],
        };
        return json(res, 200, searchRes);
      }

      if (method === 'POST' && path === ENGINE_V1_ROUTES.verbAnswer) {
        const askMode = options.mode === 'ask_me_first' && options.includeSecure;
        const ansRes: VerbOutcome<AnswerResult> = {
          status: 'done',
          answer: askMode ? '' : (options.includeSecure ? `Answer containing ${SECURE_CANARY}` : 'Safe synthesized answer.'),
          citations: [{ item_id: 'item-priv-1', start_char: 0, end_char: 10, canonical_url: null, title: 'Public Note', secure: Boolean(options.includeSecure) }],
          coverage: {
            searched_sources: ['synth_mail'], items_considered: 1, pending_extract_count: 0,
            pending_judge_count: 0, parked_failure_count: 0, unreadable_count: 0,
            partial_extract_count: 0, stale_accounts: [],
          },
          model_used: 'synthetic-secure',
          secure: Boolean(options.includeSecure),
          ...(options.includeSecure && !askMode ? { secure_marker: 'Secure, sent at your request' } : {}),
          ...(askMode ? {
            approval_required: {
              approval_id: 'apr-2', approval_url: 'http://127.0.0.1:41900/approve/apr-2',
              expires_at: 1_700_000_600_000, summary: APPROVAL_PLAIN_MSG,
            },
          } : {}),
        };
        return json(res, 200, ansRes);
      }

      if (method === 'POST' && path === ENGINE_V1_ROUTES.manage) {
        const op = body.operation as ManageOperation;
        if (op.action === 'doctor') {
          const docRes: VerbOutcome<ManageResult> = {
            status: 'done', action: 'doctor', summary: 'Doctor passed: all checks ok.',
            checks: [{ name: 'engine', status: 'ok', message: 'Engine up' }],
            passkeys: [{ credential_id: 'pk-1', rp_id: 'localhost', label: 'MacBook', created_at: 1_700_000_000_000, last_used_at: null }],
          };
          return json(res, 200, docRes);
        }
        const statusRes: VerbOutcome<ManageResult> = {
          status: 'done', action: 'status', summary: 'All sources healthy',
          data: {
            engine_version: '2.0.0-test', uptime_ms: 100, summary_line: 'All sources healthy',
            sources: [], needs_you: [],
            in_progress: { extracting: 0, judging: 0, embedding: 0, downloading_models: 0, estimated_remaining_ms: null },
            spending: [], models: [], limits: [],
          },
        };
        return json(res, 200, statusRes);
      }

      return json(res, 404, { ok: false, error: { code: 'not_found', message: 'Not found' } });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    requests,
    options,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
      server.closeAllConnections?.();
    }),
  };
}
