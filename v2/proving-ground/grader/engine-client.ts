/**
 * Sole HTTP client for the Olympus 2.0 engine `/v1` API (Plan §5.1).
 * Never imports engine code; L0's frozen `api-types.ts` replaces only this file.
 */
import { readFileSync } from 'node:fs';
import { nowMs } from '../m0/lib/stats.ts';

export type VerbName = 'list' | 'read' | 'search' | 'answer' | 'manage';
export type SearchSort = 'relevance' | 'newest';
export interface ItemFilter { source?: string | string[]; folder?: string; author?: string; person?: string; [k: string]: unknown; }
export interface SearchVerbInput { query: string; filter?: ItemFilter; sort?: SearchSort; limit?: number; cursor?: string; call_id?: string; ask_id?: string; turn_context?: string; }
export interface StepRanks { fts?: number | null; vector?: number | null; merge?: number | null; rerank?: number | null; }
export interface EngineVerbResponse {
  status?: 'ok' | 'running' | 'denied'; call_id?: string;
  items?: Array<{ id: string; kind?: string; length?: number; state?: string; secure?: boolean }>;
  item_ids?: string[]; text?: string; answer?: string;
  citations?: Array<{ item_id: string; start_char?: number; end_char?: number }>;
  coverage?: Record<string, unknown>; first_verb?: VerbName; tool_filters?: Record<string, unknown>;
  denied?: boolean; model_used?: string; ranks?: StepRanks; target_meta?: { kind?: string; length?: number; state?: string };
  next_cursor?: string; pool_capped?: boolean; counts?: Record<string, number>; total_matching?: number | string;
}
export interface EngineStatusResponse {
  ok: boolean; pid?: number; limits: Record<string, number>;
  metrics?: Record<string, { value: number | null; unit: string; sample_count?: number }>;
  must_hold?: Array<{ id: string; promise: string; passed: boolean; how_checked: string; detail: string }>;
}

export class EngineClient {
  private readonly base: string; private readonly token: string; private readonly pollIntervalMs: number; private readonly pollMaxAttempts: number;
  constructor(opts: { baseUrl: string; tokenFile: string; pollIntervalMs?: number; pollMaxAttempts?: number }) {
    this.base = opts.baseUrl.replace(/\/+$/, ''); this.token = readFileSync(opts.tokenFile, 'utf8').trim();
    this.pollIntervalMs = opts.pollIntervalMs ?? 0; this.pollMaxAttempts = opts.pollMaxAttempts ?? 0;
  }

  private async req<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ data: T; elapsedMs: number }> {
    const t0 = nowMs();
    const res = await fetch(`${this.base}${path}`, { method, headers: { Authorization: `Bearer ${this.token}`, Accept: 'application/json', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok) throw new Error(`engine_http_${res.status}:${path}`);
    return { data: (await res.json()) as T, elapsedMs: nowMs() - t0 };
  }

  health(): Promise<{ data: { ok: boolean }; elapsedMs: number }> { return this.req('GET', '/v1/health'); }
  status(): Promise<{ data: EngineStatusResponse; elapsedMs: number }> { return this.req('GET', '/v1/status'); }

  async callVerb(verb: VerbName, payload: Record<string, unknown>): Promise<{ data: EngineVerbResponse; elapsedMs: number }> {
    const path = verb === 'manage' ? '/v1/manage' : `/v1/verbs/${verb}`;
    let out = await this.req<EngineVerbResponse>('POST', path, payload);
    for (let i = 0; out.data.status === 'running' && out.data.call_id && i < this.pollMaxAttempts; i++) {
      if (this.pollIntervalMs > 0) await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      const next = await this.req<EngineVerbResponse>('POST', path, { ...payload, call_id: out.data.call_id });
      out = { data: next.data, elapsedMs: out.elapsedMs + next.elapsedMs };
    }
    return out;
  }

  async search(input: SearchVerbInput, opts: { paginate?: boolean } = {}): Promise<{ data: EngineVerbResponse; elapsedMs: number; pages: number }> {
    const mk = (cursor?: string): Record<string, unknown> => ({ query: input.query, ...(input.ask_id ? { ask_id: input.ask_id } : {}), ...(input.filter ? { filter: input.filter } : {}), ...(input.sort ? { sort: input.sort } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}), ...(cursor ? { cursor } : {}), ...(input.turn_context ? { turn_context: input.turn_context } : {}) });
    const first = await this.callVerb('search', mk(input.cursor));
    if (!opts.paginate || !first.data.next_cursor) return { ...first, pages: 1 };
    const seen = new Set<string>(input.cursor ? [input.cursor] : []);
    const merged: EngineVerbResponse = { ...first.data, items: [...(first.data.items ?? [])], item_ids: [...(first.data.item_ids ?? [])], citations: [...(first.data.citations ?? [])], pool_capped: Boolean(first.data.pool_capped) };
    let elapsedMs = first.elapsedMs; let pages = 1; let cursor: string | undefined = first.data.next_cursor;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor); const next = await this.callVerb('search', mk(cursor));
      elapsedMs += next.elapsedMs; pages++;
      if (next.data.items) merged.items!.push(...next.data.items);
      if (next.data.item_ids) merged.item_ids!.push(...next.data.item_ids);
      if (next.data.citations) merged.citations!.push(...next.data.citations);
      if (next.data.text) merged.text = [merged.text, next.data.text].filter(Boolean).join('\n');
      if (next.data.answer) merged.answer = [merged.answer, next.data.answer].filter(Boolean).join('\n');
      merged.pool_capped = Boolean(merged.pool_capped || next.data.pool_capped);
      cursor = next.data.next_cursor; merged.next_cursor = cursor;
    }
    return { data: merged, elapsedMs, pages };
  }
}
