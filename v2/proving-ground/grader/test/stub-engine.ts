/**
 * Strict `/v1` stub engine for grader tests: validates every request via Wall 1
 * (`schema.ts` derived from frozen `api-types.ts`/`memory-core`), and decides
 * policy outcomes strictly from `TurnFacts` + `manage(set_policy)` state — never
 * from a session name.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { TurnFacts } from '../../../packages/memory-core/src/contracts/surface-client.ts';
import type { LimitName, ResolvedLimitEntry } from '../../../packages/memory-core/src/limits.ts';
import {
  ENGINE_V1_ROUTES,
  type HealthResponse,
  type SecureSendMode,
  type StatusResponse,
} from '../../../packages/olympus/src/engine/api-types.ts';
import { validateRequestByRoute } from '../schema.ts';

export type StubReply = {
  httpStatus?: number;
  body: Record<string, unknown>;
  checkRequest?: (req: {
    path: string;
    input: Record<string, unknown>;
    turn: Record<string, unknown>;
  }) => string | null;
};

export function validateFrozenRequest(url: string, body: unknown): string | null {
  return validateRequestByRoute(url, body);
}

export async function startStubEngine(opts: {
  token: string;
  secureToken?: string;
  limits: Partial<Record<LimitName, number>>;
  replies: Record<string, StubReply>;
  pagedReplies?: Record<string, StubReply>;
  asyncIds?: ReadonlySet<string>;
  requestAnswerModel?: () => Promise<void>;
}): Promise<{
  server: Server;
  url: string;
  requests: Array<{ path: string; body: Record<string, unknown> }>;
  getSecureSendMode: () => SecureSendMode;
  close: () => Promise<void>;
}> {
  const seenCalls = new Set<string>();
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  let secureSendMode: SecureSendMode = 'send_it';
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const limitEntries: ResolvedLimitEntry[] = Object.entries(opts.limits).map(([name, value]) => ({
    name: name as LimitName,
    value: value!,
    defaultValue: value!,
    overridden: false,
    requiresOwnerTapToRaise: false,
  }));
  const server = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    const validToken =
      auth === `Bearer ${opts.token}` ||
      (opts.secureToken && auth === `Bearer ${opts.secureToken}`);
    if (!validToken) {
      return json(
        res,
        401, // number-ok: HTTP 401
        { ok: false, error: { code: 'unauthorized', message: 'bad token' } },
      );
    }
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === ENGINE_V1_ROUTES.health) {
      return json(res, 200, {
        // number-ok: HTTP 200
        status: 'ok',
        ready_for_reads: true,
        engine_version: '2.0.0-stub',
        uptime_ms: 100, // number-ok: stub uptime
        pid: process.pid,
        started_at: Date.now(),
      } satisfies HealthResponse);
    }
    if (req.method === 'GET' && url === ENGINE_V1_ROUTES.status) {
      return json(res, 200, {
        // number-ok: HTTP 200
        engine_version: '2.0.0-stub',
        uptime_ms: 100, // number-ok: uptime
        summary_line: 'ok',
        sources: [],
        needs_you: [],
        in_progress: {
          extracting: 0,
          judging: 0,
          embedding: 0,
          downloading_models: 0,
          estimated_remaining_ms: null,
        },
        spending: [],
        models: [],
        limits: limitEntries,
      } satisfies StatusResponse);
    }
    if (req.method !== 'POST') {
      return json(
        res,
        404, // number-ok: HTTP 404
        { ok: false, error: { code: 'not_found', message: `unknown ${url}` } },
      );
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    } catch {
      return json(
        res,
        400, // number-ok: HTTP 400
        { ok: false, error: { code: 'bad_request', message: 'invalid_json' } },
      );
    }
    const err = validateFrozenRequest(url, body);
    if (err) {
      return json(
        res,
        400, // number-ok: HTTP 400
        { ok: false, error: { code: 'bad_request', message: err } },
      );
    }
    requests.push({ path: url, body });
    const turn = body.turn as unknown as TurnFacts;
    const inp = (body.input ?? body.operation ?? {}) as Record<string, unknown>;
    if (url === ENGINE_V1_ROUTES.verbAnswer && !inp.call_id && !body.call_id) {
      await opts.requestAnswerModel?.();
    }
    if (url === ENGINE_V1_ROUTES.manage && inp.action === 'setup' && inp.op === 'set_policy') {
      if (inp.secure_send_mode === 'ask_me_first' || inp.secure_send_mode === 'send_it') {
        secureSendMode = inp.secure_send_mode;
      }
      return json(res, 200, {
        // number-ok: HTTP 200
        status: 'done',
        action: 'setup',
        summary: `secure_send_mode=${secureSendMode}`,
      });
    }
    const sid = turn.session_id;
    if (opts.asyncIds?.has(sid) && !inp.call_id && !body.call_id && !seenCalls.has(sid)) {
      seenCalls.add(sid);
      return json(res, 200, { status: 'running', call_id: `call-${sid}` }); // number-ok: 200
    }
    const hit = opts.pagedReplies?.[`${sid}:${String(inp.cursor ?? '')}`] ?? opts.replies[sid];
    if (hit) {
      if (hit.checkRequest) {
        const m = hit.checkRequest({
          path: url,
          input: inp,
          turn: body.turn as Record<string, unknown>,
        });
        if (m) {
          return json(
            res,
            400, // number-ok: HTTP 400
            { ok: false, error: { code: 'bad_request', message: `req_check:${sid}:${m}` } },
          );
        }
      }
      return json(res, hit.httpStatus ?? 200, hit.body); // number-ok: HTTP 200
    }
    // Policy decisions purely from TurnFacts + manage(set_policy), never from session_id.
    if (!turn.sender_is_owner) {
      return json(
        res,
        403, // number-ok: HTTP 403
        { ok: false, error: { code: 'forbidden', message: 'non_owner_turn_denied' } },
      );
    }
    if (turn.sender_is_owner && secureSendMode === 'ask_me_first') {
      const ref = {
        approval_id: `ap-${sid}`,
        approval_url: 'http://127.0.0.1/approve',
        expires_at: Date.now() + 60_000, // number-ok: stub expiry
        summary: 'Approval required under ask_me_first policy',
      };
      if (url === ENGINE_V1_ROUTES.manage) {
        return json(res, 200, {
          // number-ok: HTTP 200
          status: 'done',
          action: String(inp.action),
          summary: 'approval required',
          approval_required: ref,
        });
      }
      if (url === ENGINE_V1_ROUTES.verbRead) {
        return json(res, 200, {
          // number-ok: HTTP 200
          status: 'done',
          items: [],
          omitted_secure_count: 1,
          approval_required: ref,
        });
      }
    }
    return json(res, 200, {
      // number-ok: HTTP 200
      status: 'done',
      kind: 'items',
      items: [],
      total_matching: 0,
      next_cursor: null,
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    server,
    url: `http://127.0.0.1:${port}`,
    requests,
    getSecureSendMode: () => secureSendMode,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
