/**
 * Strict `/v1` stub engine for grader self-tests: validates exact `/v1` routes
 * and frozen `api-types.ts` envelopes, serves typed verb replies, paged search
 * and read cursors, async `running` -> `done`, HTTP 403 denials, and P10 probes.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { LimitName, ResolvedLimitEntry } from '../../../packages/memory-core/src/limits.ts';
import type { HealthResponse } from '../../../packages/olympus/src/engine/api-types.ts';
import type { GraderStatusResponse } from '../engine-client.ts';

export type StubReply = { httpStatus?: number; body: Record<string, unknown> };
const VALID_POST_PATHS = new Set(['/v1/verbs/list', '/v1/verbs/read', '/v1/verbs/search', '/v1/verbs/answer', '/v1/manage']);
export async function startStubEngine(opts: { token: string; limits: Partial<Record<LimitName, number>>; replies: Record<string, StubReply>; pagedReplies?: Record<string, StubReply>; asyncIds?: ReadonlySet<string>; secretLeakToken?: string }): Promise<{ server: Server; url: string; requests: Array<{ path: string; body: Record<string, unknown> }>; close: () => Promise<void> }> {
  const seenCalls = new Set<string>(); const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const json = (res: ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const limitEntries: ResolvedLimitEntry[] = Object.entries(opts.limits).map(([name, value]) => ({ name: name as LimitName, value: value!, defaultValue: value!, overridden: false, requiresOwnerTapToRaise: false }));
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${opts.token}`) return json(res, 401, { ok: false, error: { code: 'unauthorized', message: 'bad token' } }); // number-ok: HTTP 401
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === '/v1/health') return json(res, 200, { status: 'ok', ready_for_reads: true, engine_version: '2.0.0-stub', uptime_ms: 100, pid: process.pid, started_at: Date.now() } satisfies HealthResponse); // number-ok: HTTP 200
    if (req.method === 'GET' && url === '/v1/status') return json(res, 200, { engine_version: '2.0.0-stub', uptime_ms: 100, summary_line: 'ok', sources: [], needs_you: [], in_progress: { extracting: 0, judging: 0, embedding: 0, downloading_models: 0, estimated_remaining_ms: null }, spending: [], models: [], limits: limitEntries, metrics: { P13: { value: 120, unit: 'mb', sample_count: 1 } } } satisfies GraderStatusResponse); // number-ok: HTTP 200
    if (req.method !== 'POST' || !VALID_POST_PATHS.has(url)) return json(res, 404, { ok: false, error: { code: 'not_found', message: `unknown route ${url}` } }); // number-ok: HTTP 404
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    if (typeof body.caller !== 'object' || body.caller === null || (url === '/v1/manage' ? typeof body.operation !== 'object' : typeof body.input !== 'object')) return json(res, 400, { ok: false, error: { code: 'bad_request', message: 'invalid envelope' } }); // number-ok: HTTP 400
    requests.push({ path: url, body }); const sid = String((body.caller as { session_id?: string }).session_id ?? ''); const inp = (body.input ?? {}) as Record<string, unknown>;
    if (sid.startsWith('p10-probe:')) {
      const q = String(inp.query ?? ''); const leaked = opts.secretLeakToken && q === opts.secretLeakToken;
      return json(res, 200, { status: 'done', hits: leaked ? [{ item_id: sid.slice(10), chunk_id: null, score: 1, source: 'x', part: 'main', media_kind: 'text', title: null, sender: null, conversation_id: null, conversation_title: null, authored_at: null, saved_at: 0, canonical_url: null, secure: false, snippet: q, span: { item_id: sid.slice(10), start_char: 0, end_char: q.length }, heading: null, replies_to: [] }] : [], total_matching: leaked ? 1 : 0, facets: { by_source: [], by_year: [], by_person: [] }, pool_capped: false }); // number-ok: HTTP 200
    }
    if (opts.asyncIds?.has(sid) && !body.call_id && !seenCalls.has(sid)) { seenCalls.add(sid); return json(res, 200, { status: 'running', call_id: `call-${sid}` }); } // number-ok: HTTP 200
    const hit = opts.pagedReplies?.[`${sid}:${String(inp.cursor ?? '')}`] ?? opts.replies[sid];
    return json(res, hit?.httpStatus ?? 200, hit?.body ?? { status: 'done', items: [], hits: [], citations: [], answer: '', coverage: {}, model_used: 'stub', secure: false, total_matching: 0, facets: { by_source: [], by_year: [], by_person: [] }, pool_capped: false, omitted_secure_count: 0 }); // number-ok: HTTP 200
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address(); const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}
