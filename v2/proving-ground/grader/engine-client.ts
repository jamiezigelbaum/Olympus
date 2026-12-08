/**
 * Sole HTTP client for the Olympus 2.0 engine `/v1` API. Sends only frozen
 * `api-types.ts` / `memory-core/src/types.ts` fields (zero local wire extensions,
 * zero hardcoded polling defaults, zero runtime engine imports).
 */
import { readFileSync } from 'node:fs';
import type { SessionKind, TurnFacts } from '../../packages/memory-core/src/contracts/surface-client.ts';
import type { AnswerInput, AnswerResult, FormattedMessage, ListInput, ListResult, ReadInput, ReadResult, SearchInput, SearchResult, VerbOutcome } from '../../packages/memory-core/src/types.ts';
import { ENGINE_V1_ROUTES, type ApiErrorResponse, type HealthResponse, type ManageOperation, type ManageRequest, type ManageResult, type StatusResponse, type VerbAnswerRequest, type VerbListRequest, type VerbReadRequest, type VerbSearchRequest } from '../../packages/olympus/src/engine/api-types.ts';
import type { ToolName } from '../archive/asks.ts';
import { nowMs } from '../m0/lib/stats.ts';

export interface StepRanks { fts?: number | null; vector?: number | null; merge?: number | null; rerank?: number | null; }
export interface GraderMeta { first_tool?: ToolName; ranks?: StepRanks; target_meta?: { kind?: string; length?: number; state?: string }; }
export type DeniedOutcome = { readonly status: 'denied'; readonly error: ApiErrorResponse['error'] } & GraderMeta;
export type DoneOrDenied<T> = ({ readonly status: 'done' } & T & GraderMeta) | DeniedOutcome;
export type GraderStatusResponse = StatusResponse & { metrics?: Record<string, { value: number | null; unit: string; sample_count?: number }>; must_hold?: Array<{ id: string; promise: string; passed: boolean; how_checked: string; detail: string }> };

export function limitsFromStatus(status: StatusResponse): Record<string, number> { const out: Record<string, number> = {}; for (const e of status.limits ?? []) out[e.name] = e.value; return out; }
export function buildTurn(turnContext: string, sessionId: string): TurnFacts {
  const session_kind: SessionKind = turnContext === 'group' ? 'group' : turnContext === 'background' ? 'cron' : 'owner_dm';
  return { session_id: sessionId, turn_id: sessionId, session_kind, sender_is_owner: turnContext !== 'group' && turnContext !== 'other_sender' && turnContext !== 'background', supports_direct_send: false, approval_channel: 'approval_page' };
}

export class EngineClient {
  private readonly base: string; private readonly token: string; private pollIntervalMs: number | undefined; private pollMaxAttempts: number | undefined;
  constructor(opts: { baseUrl: string; tokenFile: string; pollIntervalMs?: number; pollMaxAttempts?: number }) { this.base = opts.baseUrl.replace(/\/+$/, ''); this.token = readFileSync(opts.tokenFile, 'utf8').trim(); this.pollIntervalMs = opts.pollIntervalMs; this.pollMaxAttempts = opts.pollMaxAttempts; }
  configurePolling(pollMaxAttempts: number, pollIntervalMs: number): void { this.pollMaxAttempts = pollMaxAttempts; this.pollIntervalMs = pollIntervalMs; }
  private async req<T>(method: 'GET' | 'POST', path: string, body?: unknown, allow403 = false): Promise<{ data: T | DeniedOutcome; elapsedMs: number }> {
    const t0 = nowMs(); const res = await fetch(`${this.base}${path}`, { method, headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (allow403 && res.status === 403) { const j = (await res.json()) as ApiErrorResponse & GraderMeta; return { data: { status: 'denied', error: j.error, ...(j.first_tool ? { first_tool: j.first_tool } : {}) }, elapsedMs: nowMs() - t0 }; } // number-ok: HTTP 403
    if (!res.ok) throw new Error(`engine_http_${res.status}:${path}`); return { data: (await res.json()) as T, elapsedMs: nowMs() - t0 };
  }
  health(): Promise<{ data: HealthResponse; elapsedMs: number }> { return this.req<HealthResponse>('GET', ENGINE_V1_ROUTES.health) as Promise<{ data: HealthResponse; elapsedMs: number }>; }
  status(): Promise<{ data: GraderStatusResponse; elapsedMs: number }> { return this.req<GraderStatusResponse>('GET', ENGINE_V1_ROUTES.status) as Promise<{ data: GraderStatusResponse; elapsedMs: number }>; }
  private async postPoll<T>(path: string, body: Record<string, unknown>, withCallId: (b: Record<string, unknown>, id: string) => Record<string, unknown>): Promise<{ data: DoneOrDenied<T>; elapsedMs: number }> {
    let out = await this.req<VerbOutcome<T> & GraderMeta>('POST', path, body, true);
    for (let i = 0; out.data.status === 'running' && 'call_id' in out.data && out.data.call_id; i++) {
      if (this.pollMaxAttempts === undefined || this.pollIntervalMs === undefined) throw new Error('polling_limits_not_configured');
      if (i >= this.pollMaxAttempts) break;
      if (this.pollIntervalMs > 0) await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const next = await this.req<VerbOutcome<T> & GraderMeta>('POST', path, withCallId(body, out.data.call_id), true); out = { data: next.data, elapsedMs: out.elapsedMs + next.elapsedMs };
    }
    if (out.data.status === 'running') throw new Error(`engine_async_unfinished:${path}:${out.data.call_id}`); return out as { data: DoneOrDenied<T>; elapsedMs: number };
  }
  private postVerb<T>(path: string, body: VerbListRequest | VerbReadRequest | VerbSearchRequest | VerbAnswerRequest): Promise<{ data: DoneOrDenied<T>; elapsedMs: number }> { return this.postPoll<T>(path, body as unknown as Record<string, unknown>, (b, call_id) => ({ ...b, input: { ...(b.input as Record<string, unknown>), call_id } })); }
  list(input: ListInput, turn: TurnFacts): Promise<{ data: DoneOrDenied<ListResult>; elapsedMs: number }> { return this.postVerb<ListResult>(ENGINE_V1_ROUTES.verbList, { input, turn }); }
  answer(input: AnswerInput, turn: TurnFacts): Promise<{ data: DoneOrDenied<AnswerResult>; elapsedMs: number }> { return this.postVerb<AnswerResult>(ENGINE_V1_ROUTES.verbAnswer, { input, turn }); }
  manage(operation: ManageOperation, turn: TurnFacts): Promise<{ data: DoneOrDenied<ManageResult>; elapsedMs: number }> { const body: ManageRequest = { operation, turn }; return this.postPoll<ManageResult>(ENGINE_V1_ROUTES.manage, body as unknown as Record<string, unknown>, (b, call_id) => ({ ...b, call_id })); }
  private async paged<T extends { readonly next_cursor?: string | null }, I extends { cursor?: string }>(path: string, input: I, turn: TurnFacts, paginate: boolean, merge: (a: T, n: T) => T): Promise<{ data: DoneOrDenied<T>; elapsedMs: number; pages: number }> {
    const first = await this.postVerb<T>(path, { input, turn } as VerbReadRequest | VerbSearchRequest);
    if (!paginate || first.data.status !== 'done' || !first.data.next_cursor) return { ...first, pages: 1 };
    const seen = new Set<string>(input.cursor ? [input.cursor] : []); let acc = first.data; let elapsedMs = first.elapsedMs; let pages = 1; let cursor: string | null | undefined = acc.next_cursor;
    while (cursor && !seen.has(cursor)) { seen.add(cursor); const next = await this.postVerb<T>(path, { input: { ...input, cursor }, turn } as VerbReadRequest | VerbSearchRequest); elapsedMs += next.elapsedMs; pages++; if (next.data.status !== 'done') break; acc = { ...acc, ...merge(acc, next.data) }; cursor = next.data.next_cursor; }
    return { data: acc, elapsedMs, pages };
  }
  read(input: ReadInput, turn: TurnFacts, opts: { paginate?: boolean } = {}): Promise<{ data: DoneOrDenied<ReadResult>; elapsedMs: number; pages: number }> { return this.paged<ReadResult, ReadInput>(ENGINE_V1_ROUTES.verbRead, input, turn, opts.paginate === true, (a, n) => ({ ...a, items: [...a.items, ...n.items], ...(a.messages || n.messages ? { messages: [...(a.messages ?? []), ...(n.messages ?? [])] as FormattedMessage[] } : {}), next_cursor: n.next_cursor })); }
  search(input: SearchInput, turn: TurnFacts, opts: { paginate?: boolean } = {}): Promise<{ data: DoneOrDenied<SearchResult>; elapsedMs: number; pages: number }> { return this.paged<SearchResult, SearchInput>(ENGINE_V1_ROUTES.verbSearch, input, turn, opts.paginate === true, (a, n) => ({ ...a, hits: [...a.hits, ...n.hits], pool_capped: a.pool_capped || n.pool_capped, next_cursor: n.next_cursor })); }
}
