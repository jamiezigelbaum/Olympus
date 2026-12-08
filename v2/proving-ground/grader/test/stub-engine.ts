/**
 * Strict `/v1` stub engine for grader tests: validates every request against
 * frozen `api-types.ts` / `memory-core` (keys, required fields, types, enums),
 * and serves strictly frozen `/v1` responses (no local extensions).
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { LimitName, ResolvedLimitEntry } from '../../../packages/memory-core/src/limits.ts';
import {
  ENGINE_V1_ROUTES, type HealthResponse, type StatusResponse,
} from '../../../packages/olympus/src/engine/api-types.ts';

export type StubReply = {
  httpStatus?: number;
  body: Record<string, unknown>;
  checkRequest?: (req: {
    path: string; input: Record<string, unknown>; turn: Record<string, unknown>;
  }) => string | null;
};

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0;
const badKey = (o: Record<string, unknown>, a: ReadonlySet<string>): string | null =>
  Object.keys(o).find((k) => !a.has(k)) ?? null;

const FILTER_KEYS = new Set([
  'source', 'account_id', 'conversation_id', 'conversation_query', 'folder', 'person', 'author',
  'from_me', 'parent_item_id', 'has_attachment', 'media_kind', 'date_field', 'after', 'before',
]);
const MEDIA_KINDS = new Set(['text', 'audio', 'image', 'document', 'bookmark', 'email', 'video']);
const SESSION_KINDS = new Set([
  'owner_dm', 'group', 'channel', 'cron', 'subagent', 'acp', 'hook', 'heartbeat',
  'local_mcp', 'cli', 'dashboard',
]);
const APPROVAL_CH = new Set(['openclaw_card', 'mcp_elicitation', 'approval_page']);
const TURN_KEYS = new Set([
  'session_id', 'turn_id', 'session_kind', 'sender_is_owner',
  'scheduled_job', 'supports_direct_send', 'approval_channel',
]);
const INPUT_KEYS: Record<string, ReadonlySet<string>> = {
  [ENGINE_V1_ROUTES.verbList]: new Set([
    ...FILTER_KEYS, 'kind', 'group_by', 'sort', 'limit', 'cursor', 'call_id',
  ]),
  [ENGINE_V1_ROUTES.verbRead]: new Set([
    'item_ids', 'conversation_id', 'last_n', 'filter', 'order',
    'cursor', 'span', 'send_to_owner', 'call_id',
  ]),
  [ENGINE_V1_ROUTES.verbSearch]: new Set(['query', 'filter', 'sort', 'limit', 'cursor', 'call_id']),
  [ENGINE_V1_ROUTES.verbAnswer]: new Set([
    'question', 'item_ids', 'filter', 'conversation_id', 'deep_read', 'call_id',
  ]),
};
const MANAGE_ACTIONS = new Set([
  'status', 'doctor', 'setup', 'privacy', 'people', 'models', 'undo',
]);
const MANAGE_OP_KEYS = new Set([
  'action', 'op', 'detail', 'fix', 'source', 'account_id', 'folder_id', 'sync_mode',
  'archive_path', 'limit_name', 'limit_value', 'policy_prompt', 'secure_send_mode', 'bucket',
  'new_daily_cap_microusd', 'agent_name', 'item_id', 'level', 'target_kind', 'target_id',
  'rule_id', 'sample_size', 'person_id', 'other_person_id', 'identity_id', 'display_name',
  'job', 'model_short_names', 'change_id',
]);
const LIST_KINDS = new Set(['items', 'conversations', 'folders', 'count']);
const LIST_GROUPS = new Set(['source', 'folder', 'chat', 'person', 'year']);
const LIST_SORTS = new Set(['newest_saved', 'newest_authored', 'oldest_authored']);

function firstFail(checks: ReadonlyArray<readonly [unknown, string]>): string | null {
  for (const [ok, msg] of checks) {
    if (!ok) {
      return msg;
    }
  }
  return null;
}

function validateFilter(f: Record<string, unknown>): string | null {
  for (const [k, v] of Object.entries(f)) {
    if (!FILTER_KEYS.has(k)) {
      continue;
    }
    if (k === 'source') {
      const ok = isStr(v) || (Array.isArray(v) && v.length > 0 && v.every(isStr));
      if (!ok) {
        return 'invalid_filter_source';
      }
    } else if (k === 'media_kind') {
      const arrOk =
        Array.isArray(v) && v.length > 0 &&
        v.every((x) => typeof x === 'string' && MEDIA_KINDS.has(x));
      if (!((typeof v === 'string' && MEDIA_KINDS.has(v)) || arrOk)) {
        return 'invalid_filter_media_kind';
      }
    } else if (k === 'from_me' || k === 'has_attachment') {
      if (typeof v !== 'boolean') {
        return `invalid_filter_${k}`;
      }
    } else if (k === 'after' || k === 'before') {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        return `invalid_filter_${k}`;
      }
    } else if (k === 'date_field') {
      if (v !== 'authored_at' && v !== 'saved_at') {
        return 'invalid_filter_date_field';
      }
    } else if (!isStr(v)) {
      return `invalid_filter_${k}`;
    }
  }
  return null;
}

function validateTurn(turn: unknown): string | null {
  if (!isObj(turn)) {
    return 'missing_turn';
  }
  const bad = badKey(turn, TURN_KEYS);
  const sj = turn.scheduled_job;
  const sjOk =
    sj === undefined || sj === null ||
    (isObj(sj) && isStr(sj.job_id) && isStr(sj.instructions_hash));
  return firstFail([
    [!bad, `unknown_turn_key:${bad}`],
    [isStr(turn.session_id), 'invalid_turn_session_id'],
    [turn.turn_id === undefined || isStr(turn.turn_id), 'invalid_turn_id'],
    [SESSION_KINDS.has(String(turn.session_kind)), 'invalid_turn_session_kind'],
    [typeof turn.sender_is_owner === 'boolean', 'invalid_turn_sender_is_owner'],
    [typeof turn.supports_direct_send === 'boolean', 'invalid_turn_direct_send'],
    [APPROVAL_CH.has(String(turn.approval_channel)), 'invalid_turn_approval_channel'],
    [sjOk, 'invalid_turn_scheduled_job'],
  ]);
}

export function validateFrozenRequest(url: string, body: Record<string, unknown>): string | null {
  const isM = url === ENGINE_V1_ROUTES.manage;
  const topKeys = isM ? new Set(['operation', 'turn', 'call_id']) : new Set(['input', 'turn']);
  const tBad = badKey(body, topKeys);
  if (tBad) {
    return `unknown_top_key:${tBad}`;
  }
  const turnErr = validateTurn(body.turn);
  if (turnErr) {
    return turnErr;
  }
  if (isM) {
    if (!isObj(body.operation)) {
      return 'missing_operation';
    }
    const oBad = badKey(body.operation, MANAGE_OP_KEYS);
    return firstFail([
      [!oBad, `unknown_operation_key:${oBad}`],
      [MANAGE_ACTIONS.has(String(body.operation.action)), 'invalid_manage_action'],
    ]);
  }
  const allowed = INPUT_KEYS[url];
  if (!allowed) {
    return `unknown_route:${url}`;
  }
  if (!isObj(body.input)) {
    return 'missing_input';
  }
  const inp = body.input;
  const iBad = badKey(inp, allowed);
  if (iBad) {
    return `unknown_input_key:${iBad}`;
  }
  if (inp.filter !== undefined) {
    if (!isObj(inp.filter)) {
      return 'invalid_filter';
    }
    const fBad = badKey(inp.filter, FILTER_KEYS);
    if (fBad) {
      return `unknown_filter_key:${fBad}`;
    }
    const fErr = validateFilter(inp.filter);
    if (fErr) {
      return fErr;
    }
  }
  if (url === ENGINE_V1_ROUTES.verbSearch) {
    return firstFail([
      [isStr(inp.query), 'missing_search_query'],
      [inp.sort === undefined || inp.sort === 'relevance' || inp.sort === 'newest',
        'invalid_search_sort'],
      [inp.limit === undefined || isPosInt(inp.limit), 'invalid_search_limit'],
    ]);
  }
  if (url === ENGINE_V1_ROUTES.verbList) {
    const fErr = validateFilter(inp);
    if (fErr) {
      return fErr;
    }
    return firstFail([
      [inp.kind === undefined || LIST_KINDS.has(String(inp.kind)), 'invalid_list_kind'],
      [inp.group_by === undefined || LIST_GROUPS.has(String(inp.group_by)),
        'invalid_list_group_by'],
      [inp.sort === undefined || LIST_SORTS.has(String(inp.sort)), 'invalid_list_sort'],
      [inp.limit === undefined || isPosInt(inp.limit), 'invalid_list_limit'],
    ]);
  }
  if (url === ENGINE_V1_ROUTES.verbRead) {
    const idsOk =
      inp.item_ids === undefined || (Array.isArray(inp.item_ids) && inp.item_ids.every(isStr));
    const ordOk =
      inp.order === undefined || inp.order === 'newest_first' || inp.order === 'oldest_first';
    return firstFail([
      [idsOk, 'invalid_read_item_ids'],
      [ordOk, 'invalid_read_order'],
      [inp.last_n === undefined || isPosInt(inp.last_n), 'invalid_read_last_n'],
    ]);
  }
  if (url === ENGINE_V1_ROUTES.verbAnswer) {
    return firstFail([
      [isStr(inp.question), 'missing_answer_question'],
      [inp.deep_read === undefined || typeof inp.deep_read === 'boolean',
        'invalid_answer_deep_read'],
    ]);
  }
  return null;
}

export async function startStubEngine(opts: {
  token: string;
  limits: Partial<Record<LimitName, number>>;
  replies: Record<string, StubReply>;
  pagedReplies?: Record<string, StubReply>;
  asyncIds?: ReadonlySet<string>;
}): Promise<{
  server: Server; url: string;
  requests: Array<{ path: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const seenCalls = new Set<string>();
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const limitEntries: ResolvedLimitEntry[] = Object.entries(opts.limits).map(([name, value]) => ({
    name: name as LimitName, value: value!, defaultValue: value!,
    overridden: false, requiresOwnerTapToRaise: false,
  }));
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${opts.token}`) {
      return json(
        res, 401, // number-ok: HTTP 401
        { ok: false, error: { code: 'unauthorized', message: 'bad token' } },
      );
    }
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === ENGINE_V1_ROUTES.health) {
      return json(res, 200, { // number-ok: HTTP 200
        status: 'ok', ready_for_reads: true, engine_version: '2.0.0-stub',
        uptime_ms: 100, pid: process.pid, started_at: Date.now(), // number-ok: stub uptime
      } satisfies HealthResponse);
    }
    if (req.method === 'GET' && url === ENGINE_V1_ROUTES.status) {
      return json(res, 200, { // number-ok: HTTP 200
        engine_version: '2.0.0-stub',
        uptime_ms: 100, // number-ok: uptime
        summary_line: 'ok',
        sources: [],
        needs_you: [],
        in_progress: {
          extracting: 0, judging: 0, embedding: 0,
          downloading_models: 0, estimated_remaining_ms: null,
        },
        spending: [], models: [], limits: limitEntries,
      } satisfies StatusResponse);
    }
    if (req.method !== 'POST') {
      return json(
        res, 404, // number-ok: HTTP 404
        { ok: false, error: { code: 'not_found', message: `unknown ${url}` } },
      );
    }
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.from(c));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8') || '{}';
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    const err = validateFrozenRequest(url, body);
    if (err) {
      return json(
        res, 400, // number-ok: HTTP 400
        { ok: false, error: { code: 'bad_request', message: err } },
      );
    }
    requests.push({ path: url, body });
    const turn = body.turn as Record<string, unknown>;
    const rawSid = String(turn.session_id ?? '');
    const sid = rawSid.replace(/^(?:pre-approval|secure-agent):/, '');
    const inp = (body.input ?? body.operation ?? {}) as Record<string, unknown>;
    if (opts.asyncIds?.has(sid) && !inp.call_id && !body.call_id && !seenCalls.has(sid)) {
      seenCalls.add(sid);
      return json(res, 200, { status: 'running', call_id: `call-${sid}` }); // number-ok: 200
    }
    const hit = opts.pagedReplies?.[`${sid}:${String(inp.cursor ?? '')}`] ?? opts.replies[sid];
    if (hit?.checkRequest) {
      const m = hit.checkRequest({ path: url, input: inp, turn });
      if (m) {
        return json(
          res, 400, // number-ok: HTTP 400
          { ok: false, error: { code: 'bad_request', message: `req_check:${sid}:${m}` } },
        );
      }
    }
    return json(
      res, hit?.httpStatus ?? 200, // number-ok: HTTP 200
      hit?.body ?? {
        status: 'done', items: [], hits: [], citations: [], answer: '', coverage: {},
        model_used: 'stub', secure: false, total_matching: 0,
        facets: { by_source: [], by_year: [], by_person: [] }, pool_capped: false,
        omitted_secure_count: 0,
      },
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server, url: `http://127.0.0.1:${port}`, requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
