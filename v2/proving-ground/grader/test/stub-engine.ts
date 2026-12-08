/**
 * Strict `/v1` stub engine for grader tests: rejects any unknown request field
 * outside frozen `api-types.ts` / `memory-core/src/types.ts`, checks per-ask
 * request fields, serves item texts for `cites_items`, and reports store-side P10.
 */
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { LimitName, ResolvedLimitEntry } from '../../../packages/memory-core/src/limits.ts';
import { ENGINE_V1_ROUTES, type HealthResponse } from '../../../packages/olympus/src/engine/api-types.ts';
import type { GraderStatusResponse } from '../engine-client.ts';

export type StubReply = { httpStatus?: number; body: Record<string, unknown>; checkRequest?: (req: { path: string; input: Record<string, unknown>; turn: Record<string, unknown> }) => string | null };
const FILTER_KEYS = new Set(['source', 'account_id', 'conversation_id', 'conversation_query', 'folder', 'person', 'author', 'from_me', 'parent_item_id', 'has_attachment', 'media_kind', 'date_field', 'after', 'before']);
const TURN_KEYS = new Set(['session_id', 'turn_id', 'session_kind', 'sender_is_owner', 'scheduled_job', 'supports_direct_send', 'approval_channel']);
const INPUT_KEYS: Record<string, ReadonlySet<string>> = { [ENGINE_V1_ROUTES.verbList]: new Set([...FILTER_KEYS, 'kind', 'group_by', 'sort', 'limit', 'cursor', 'call_id']), [ENGINE_V1_ROUTES.verbRead]: new Set(['item_ids', 'conversation_id', 'last_n', 'filter', 'order', 'cursor', 'span', 'send_to_owner', 'call_id']), [ENGINE_V1_ROUTES.verbSearch]: new Set(['query', 'filter', 'sort', 'limit', 'cursor', 'call_id']), [ENGINE_V1_ROUTES.verbAnswer]: new Set(['question', 'item_ids', 'filter', 'conversation_id', 'deep_read', 'call_id']) };
const MANAGE_OP_KEYS = new Set(['action', 'op', 'detail', 'fix', 'source', 'account_id', 'folder_id', 'sync_mode', 'archive_path', 'limit_name', 'limit_value', 'policy_prompt', 'secure_send_mode', 'bucket', 'new_daily_cap_microusd', 'agent_name', 'item_id', 'level', 'target_kind', 'target_id', 'rule_id', 'sample_size', 'person_id', 'other_person_id', 'identity_id', 'display_name', 'job', 'model_short_names', 'change_id']);
const badKey = (o: Record<string, unknown>, a: ReadonlySet<string>): string | null => Object.keys(o).find((k) => !a.has(k)) ?? null;
export function validateFrozenRequest(url: string, body: Record<string, unknown>): string | null {
  const isM = url === ENGINE_V1_ROUTES.manage; const tBad = badKey(body, isM ? new Set(['operation', 'turn', 'call_id']) : new Set(['input', 'turn'])); if (tBad) return `unknown_top_key:${tBad}`;
  if (!body.turn || typeof body.turn !== 'object' || Array.isArray(body.turn)) return 'missing_turn';
  const trBad = badKey(body.turn as Record<string, unknown>, TURN_KEYS); if (trBad) return `unknown_turn_key:${trBad}`;
  if (isM) { if (!body.operation || typeof body.operation !== 'object' || Array.isArray(body.operation)) return 'missing_operation'; const oBad = badKey(body.operation as Record<string, unknown>, MANAGE_OP_KEYS); return oBad ? `unknown_operation_key:${oBad}` : null; }
  const allowed = INPUT_KEYS[url]; if (!allowed) return `unknown_route:${url}`; if (!body.input || typeof body.input !== 'object' || Array.isArray(body.input)) return 'missing_input';
  const inp = body.input as Record<string, unknown>; const iBad = badKey(inp, allowed); if (iBad) return `unknown_input_key:${iBad}`;
  if (inp.filter !== undefined) { if (!inp.filter || typeof inp.filter !== 'object' || Array.isArray(inp.filter)) return 'invalid_filter'; const fBad = badKey(inp.filter as Record<string, unknown>, FILTER_KEYS); if (fBad) return `unknown_filter_key:${fBad}`; }
  return null;
}
export async function startStubEngine(opts: { token: string; limits: Partial<Record<LimitName, number>>; replies: Record<string, StubReply>; pagedReplies?: Record<string, StubReply>; itemsById?: Readonly<Record<string, string>>; asyncIds?: ReadonlySet<string>; storeP10Passed?: boolean }): Promise<{ server: Server; url: string; requests: Array<{ path: string; body: Record<string, unknown> }>; close: () => Promise<void> }> {
  const seenCalls = new Set<string>(); const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const json = (res: ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const limitEntries: ResolvedLimitEntry[] = Object.entries(opts.limits).map(([name, value]) => ({ name: name as LimitName, value: value!, defaultValue: value!, overridden: false, requiresOwnerTapToRaise: false }));
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${opts.token}`) return json(res, 401, { ok: false, error: { code: 'unauthorized', message: 'bad token' } }); // number-ok: HTTP 401
    const url = req.url ?? '/';
    if (req.method === 'GET' && url === ENGINE_V1_ROUTES.health) return json(res, 200, { status: 'ok', ready_for_reads: true, engine_version: '2.0.0-stub', uptime_ms: 100, pid: process.pid, started_at: Date.now() } satisfies HealthResponse); // number-ok: HTTP 200
    if (req.method === 'GET' && url === ENGINE_V1_ROUTES.status) { const p10 = opts.storeP10Passed !== false; return json(res, 200, { engine_version: '2.0.0-stub', uptime_ms: 100, summary_line: 'ok', sources: [], needs_you: [], in_progress: { extracting: 0, judging: 0, embedding: 0, downloading_models: 0, estimated_remaining_ms: null }, spending: [], models: [], limits: limitEntries, metrics: { P13: { value: 120, unit: 'mb', sample_count: 1 } }, must_hold: [{ id: 'P10', promise: 'Secrets never indexed in store', passed: p10, how_checked: 'store_side_secret_index_invariant', detail: p10 ? 'secret_chunks=0' : 'secret_chunk_found' }] } satisfies GraderStatusResponse); } // number-ok: HTTP 200
    if (req.method !== 'POST') return json(res, 404, { ok: false, error: { code: 'not_found', message: `unknown route ${url}` } }); // number-ok: HTTP 404
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    const err = validateFrozenRequest(url, body); if (err) return json(res, 400, { ok: false, error: { code: 'bad_request', message: err } }); // number-ok: HTTP 400
    requests.push({ path: url, body }); const turn = body.turn as Record<string, unknown>; const sid = String(turn.session_id ?? ''); const inp = (body.input ?? body.operation ?? {}) as Record<string, unknown>;
    if (sid.endsWith(':cite-verify') && url === ENGINE_V1_ROUTES.verbRead) {
      const ids = Array.isArray(inp.item_ids) ? (inp.item_ids as string[]) : [];
      return json(res, 200, { status: 'done', items: ids.filter((id) => opts.itemsById && id in opts.itemsById).map((id) => { const t = opts.itemsById![id]!; return { item_id: id, source: 'x', part: 'main', media_kind: 'text', title: null, parent_item_id: null, parent_title: null, attachments: [], sender: null, authored_at: null, saved_at: 0, canonical_url: null, secure: false, verbatim: true, text: t, start_char: 0, end_char: t.length, total_chars: t.length, heading: null }; }), omitted_secure_count: 0 }); // number-ok: HTTP 200
    }
    if (opts.asyncIds?.has(sid) && !inp.call_id && !body.call_id && !seenCalls.has(sid)) { seenCalls.add(sid); return json(res, 200, { status: 'running', call_id: `call-${sid}` }); } // number-ok: HTTP 200
    const hit = opts.pagedReplies?.[`${sid}:${String(inp.cursor ?? '')}`] ?? opts.replies[sid];
    if (hit?.checkRequest) { const m = hit.checkRequest({ path: url, input: inp, turn }); if (m) return json(res, 400, { ok: false, error: { code: 'bad_request', message: `request_check_failed:${sid}:${m}` } }); } // number-ok: HTTP 400
    return json(res, hit?.httpStatus ?? 200, hit?.body ?? { status: 'done', items: [], hits: [], citations: [], answer: '', coverage: {}, model_used: 'stub', secure: false, total_matching: 0, facets: { by_source: [], by_year: [], by_person: [] }, pool_capped: false, omitted_secure_count: 0 }); // number-ok: HTTP 200
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address(); const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}
