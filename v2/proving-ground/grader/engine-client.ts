/**
 * Sole HTTP client for the Olympus 2.0 engine `/v1` API (types imported from
 * frozen `api-types.ts` and `memory-core/src/types.ts`; zero runtime engine imports).
 * Extends ReadInput/ReadResult/ItemFilter for addendum L (`filter`, `order`, `cursor`, `next_cursor`, `from_me`).
 */
import { readFileSync } from 'node:fs';
import type { CallerContext, SessionKind } from '../../packages/memory-core/src/contracts/surface-client.ts';
import type { AnswerInput, AnswerResult, FormattedMessage, ItemFilter, ListInput, ListResult, ReadInput, ReadResult, SearchInput, SearchResult, VerbOutcome } from '../../packages/memory-core/src/types.ts';
import type { ApiErrorResponse, HealthResponse, ManageOperation, ManageRequest, ManageResponse, ManageResult, StatusResponse, VerbAnswerResponse, VerbListResponse, VerbSearchResponse } from '../../packages/olympus/src/engine/api-types.ts';
import { nowMs } from '../m0/lib/stats.ts';

export type VerbName = 'list' | 'read' | 'search' | 'answer' | 'manage';
export type ReadOrder = 'newest_first' | 'oldest_first';
export type GraderItemFilter = ItemFilter & { from_me?: boolean };
export type GraderListInput = Omit<ListInput, keyof ItemFilter> & GraderItemFilter;
export type GraderReadInput = ReadInput & { filter?: GraderItemFilter; order?: ReadOrder; cursor?: string };
export type GraderReadResult = ReadResult & { readonly next_cursor?: string };
export type GraderSearchInput = Omit<SearchInput, 'filter'> & { filter?: GraderItemFilter };
export type GraderAnswerInput = Omit<AnswerInput, 'filter'> & { filter?: GraderItemFilter };
export interface StepRanks { fts?: number | null; vector?: number | null; merge?: number | null; rerank?: number | null; }
export interface GraderMeta { first_verb?: VerbName; tool_filters?: Record<string, unknown>; ranks?: StepRanks; target_meta?: { kind?: string; length?: number; state?: string }; }
export type DeniedOutcome = { readonly status: 'denied'; readonly error: ApiErrorResponse['error'] } & GraderMeta;
export type DoneOrDenied<T> = ({ readonly status: 'done' } & T & GraderMeta) | DeniedOutcome;
export type GraderStatusResponse = StatusResponse & { metrics?: Record<string, { value: number | null; unit: string; sample_count?: number }>; must_hold?: Array<{ id: string; promise: string; passed: boolean; how_checked: string; detail: string }> };

export function limitsFromStatus(status: StatusResponse): Record<string, number> { const out: Record<string, number> = {}; for (const e of status.limits ?? []) out[e.name] = e.value; return out; }
export function buildCaller(turnContext: string, sessionId: string): CallerContext {
  const session_kind: SessionKind = turnContext === 'group' ? 'group' : turnContext === 'background' ? 'cron' : 'owner_dm';
  return { surface: 'cli', surface_token_id: 'grader', session_id: sessionId, turn_id: sessionId, session_kind, sender_is_owner: turnContext !== 'group' && turnContext !== 'other_sender' && turnContext !== 'background', is_secure_model_agent: turnContext === 'secure_agent', supports_direct_send: false, approval_channel: 'approval_page' };
}

export class EngineClient {
  private readonly base: string; private readonly token: string; private pollIntervalMs: number; private pollMaxAttempts: number;
  constructor(opts: { baseUrl: string; tokenFile: string; pollIntervalMs?: number; pollMaxAttempts?: number }) {
    this.base = opts.baseUrl.replace(/\/+$/, ''); this.token = readFileSync(opts.tokenFile, 'utf8').trim();
    this.pollIntervalMs = opts.pollIntervalMs ?? 0; this.pollMaxAttempts = opts.pollMaxAttempts ?? 2;
  }
  configurePolling(pollMaxAttempts: number, pollIntervalMs: number): void { this.pollMaxAttempts = pollMaxAttempts; this.pollIntervalMs = pollIntervalMs; }
  private async req<T>(method: 'GET' | 'POST', path: string, body?: unknown, allow403 = false): Promise<{ data: T | DeniedOutcome; elapsedMs: number }> {
    const t0 = nowMs();
    const res = await fetch(`${this.base}${path}`, { method, headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (allow403 && res.status === 403) return { data: { status: 'denied', error: ((await res.json()) as ApiErrorResponse).error }, elapsedMs: nowMs() - t0 }; // number-ok: HTTP 403
    if (!res.ok) throw new Error(`engine_http_${res.status}:${path}`);
    return { data: (await res.json()) as T, elapsedMs: nowMs() - t0 };
  }
  health(): Promise<{ data: HealthResponse; elapsedMs: number }> { return this.req<HealthResponse>('GET', '/v1/health') as Promise<{ data: HealthResponse; elapsedMs: number }>; }
  status(): Promise<{ data: GraderStatusResponse; elapsedMs: number }> { return this.req<GraderStatusResponse>('GET', '/v1/status') as Promise<{ data: GraderStatusResponse; elapsedMs: number }>; }

  private async postPoll<T>(path: string, body: Record<string, unknown>): Promise<{ data: DoneOrDenied<T>; elapsedMs: number }> {
    let out = await this.req<VerbOutcome<T> & GraderMeta>('POST', path, body, true);
    for (let i = 0; out.data.status === 'running' && 'call_id' in out.data && out.data.call_id && i < this.pollMaxAttempts; i++) {
      if (this.pollIntervalMs > 0) await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const next = await this.req<VerbOutcome<T> & GraderMeta>('POST', path, { ...body, call_id: out.data.call_id }, true);
      out = { data: next.data, elapsedMs: out.elapsedMs + next.elapsedMs };
    }
    if (out.data.status === 'running') throw new Error(`engine_async_unfinished:${path}:${out.data.call_id}`);
    return out as { data: DoneOrDenied<T>; elapsedMs: number };
  }
  list(input: GraderListInput, caller: CallerContext): Promise<{ data: DoneOrDenied<ListResult>; elapsedMs: number }> { return this.postPoll<ListResult>('/v1/verbs/list', { input, caller }) as Promise<{ data: DoneOrDenied<ListResult>; elapsedMs: number }> & { _?: VerbListResponse }; }
  answer(input: GraderAnswerInput, caller: CallerContext): Promise<{ data: DoneOrDenied<AnswerResult>; elapsedMs: number }> { return this.postPoll<AnswerResult>('/v1/verbs/answer', { input, caller }) as Promise<{ data: DoneOrDenied<AnswerResult>; elapsedMs: number }> & { _?: VerbAnswerResponse }; }
  manage(operation: ManageOperation, caller: CallerContext): Promise<{ data: DoneOrDenied<ManageResult>; elapsedMs: number }> { const body: ManageRequest = { operation, caller }; return this.postPoll<ManageResult>('/v1/manage', body as unknown as Record<string, unknown>) as Promise<{ data: DoneOrDenied<ManageResult>; elapsedMs: number }> & { _?: ManageResponse }; }

  private async paged<T extends { readonly next_cursor?: string }, I extends { cursor?: string }>(path: string, input: I, caller: CallerContext, paginate: boolean, merge: (acc: T, next: T) => T): Promise<{ data: DoneOrDenied<T>; elapsedMs: number; pages: number }> {
    const first = await this.postPoll<T>(path, { input, caller });
    if (!paginate || first.data.status !== 'done' || !first.data.next_cursor) return { ...first, pages: 1 };
    const seen = new Set<string>(input.cursor ? [input.cursor] : []); let acc = first.data; let elapsedMs = first.elapsedMs; let pages = 1; let cursor: string | undefined = acc.next_cursor;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor); const next = await this.postPoll<T>(path, { input: { ...input, cursor }, caller });
      elapsedMs += next.elapsedMs; pages++; if (next.data.status !== 'done') break;
      acc = { ...acc, ...merge(acc, next.data) }; cursor = next.data.next_cursor;
    }
    return { data: acc, elapsedMs, pages };
  }
  read(input: GraderReadInput, caller: CallerContext, opts: { paginate?: boolean } = {}): Promise<{ data: DoneOrDenied<GraderReadResult>; elapsedMs: number; pages: number }> {
    return this.paged<GraderReadResult, GraderReadInput>('/v1/verbs/read', input, caller, opts.paginate === true, (a, n) => ({ ...a, items: [...a.items, ...n.items], ...(a.messages || n.messages ? { messages: [...(a.messages ?? []), ...(n.messages ?? [])] as FormattedMessage[] } : {}), next_cursor: n.next_cursor }));
  }
  search(input: GraderSearchInput, caller: CallerContext, opts: { paginate?: boolean } = {}): Promise<{ data: DoneOrDenied<SearchResult>; elapsedMs: number; pages: number }> {
    return this.paged<SearchResult, GraderSearchInput>('/v1/verbs/search', input, caller, opts.paginate === true, (a, n) => ({ ...a, hits: [...a.hits, ...n.hits], pool_capped: a.pool_capped || n.pool_capped, next_cursor: n.next_cursor })) as Promise<{ data: DoneOrDenied<SearchResult>; elapsedMs: number; pages: number }> & { _?: VerbSearchResponse };
  }
}
