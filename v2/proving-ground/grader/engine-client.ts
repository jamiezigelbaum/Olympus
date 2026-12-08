/**
 * Sole HTTP client for the Olympus 2.0 engine `/v1` API. Uses strictly frozen
 * `api-types.ts` and `memory-core` types (zero local wire extensions, zero
 * hardcoded or repurposed polling defaults, zero runtime engine imports).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type {
  SessionKind, TurnFacts,
} from '../../packages/memory-core/src/contracts/surface-client.ts';
import type {
  AnswerInput, AnswerResult, FormattedMessage, ListInput, ListResult,
  ReadInput, ReadResult, SearchInput, SearchResult, VerbOutcome,
} from '../../packages/memory-core/src/types.ts';
import {
  ENGINE_V1_ROUTES, type ApiErrorResponse, type HealthResponse, type ManageOperation,
  type ManageRequest, type ManageResult, type StatusResponse,
  type VerbAnswerRequest, type VerbListRequest, type VerbReadRequest, type VerbSearchRequest,
} from '../../packages/olympus/src/engine/api-types.ts';
import type { TurnContext } from '../archive/asks.ts';

export type DeniedOutcome = {
  readonly status: 'denied';
  readonly error: ApiErrorResponse['error'];
};
export type DoneOrDenied<T> = ({ readonly status: 'done' } & T) | DeniedOutcome;

export const nowMs = (): number => Number(process.hrtime.bigint()) / 1_000_000; // number-ok: ns->ms

export function limitsFromStatus(status: StatusResponse): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of status.limits ?? []) {
    out[e.name] = e.value;
  }
  return out;
}

const TURN_KIND: Record<TurnContext, [SessionKind, boolean, string]> = {
  owner: ['owner_dm', true, ''],
  pre_approval: ['owner_dm', true, 'pre-approval:'],
  secure_agent: ['owner_dm', true, 'secure-agent:'],
  group: ['group', false, ''],
  other_sender: ['channel', false, ''],
  background: ['cron', false, ''],
};

export function buildTurn(turnContext: TurnContext, sessionId: string): TurnFacts {
  const spec = TURN_KIND[turnContext];
  if (!spec) {
    throw new Error(`unknown_turn_context:${String(turnContext)}`);
  }
  const [session_kind, sender_is_owner, pfx] = spec;
  const id = `${pfx}${sessionId}`;
  return {
    session_id: id,
    turn_id: id,
    session_kind,
    sender_is_owner,
    ...(turnContext === 'background'
      ? {
          scheduled_job: {
            job_id: sessionId,
            instructions_hash: createHash('sha256').update(sessionId).digest('hex'),
          },
        }
      : {}),
    supports_direct_send: false,
    approval_channel: 'approval_page',
  };
}

export class EngineClient {
  private readonly base: string;
  private readonly token: string;
  private readonly secureToken: string | null;
  private pollIntervalMs: number | undefined;
  private pollMaxAttempts: number | undefined;

  constructor(opts: {
    baseUrl: string;
    tokenFile: string;
    secureTokenFile?: string;
    pollIntervalMs?: number;
    pollMaxAttempts?: number;
  }) {
    this.base = opts.baseUrl.replace(/\/+$/, '');
    this.token = readFileSync(opts.tokenFile, 'utf8').trim();
    this.secureToken = opts.secureTokenFile
      ? readFileSync(opts.secureTokenFile, 'utf8').trim()
      : null;
    this.pollIntervalMs = opts.pollIntervalMs;
    this.pollMaxAttempts = opts.pollMaxAttempts;
  }

  configurePolling(pollMaxAttempts: number, pollIntervalMs: number): void {
    this.pollMaxAttempts = pollMaxAttempts;
    this.pollIntervalMs = pollIntervalMs;
  }

  private async req<T>(
    method: 'GET' | 'POST', path: string, body?: unknown, allow403 = false, useSecure = false,
  ): Promise<{ data: T | DeniedOutcome; elapsedMs: number }> {
    const t0 = nowMs();
    const tok = useSecure && this.secureToken ? this.secureToken : this.token;
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${tok}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (allow403 && res.status === 403) { // number-ok: HTTP 403
      const j = (await res.json()) as ApiErrorResponse;
      return { data: { status: 'denied', error: j.error }, elapsedMs: nowMs() - t0 };
    }
    if (!res.ok) {
      throw new Error(`engine_http_${res.status}:${path}`);
    }
    return { data: (await res.json()) as T, elapsedMs: nowMs() - t0 };
  }

  health() {
    return this.req<HealthResponse>('GET', ENGINE_V1_ROUTES.health) as Promise<{
      data: HealthResponse; elapsedMs: number;
    }>;
  }

  status() {
    return this.req<StatusResponse>('GET', ENGINE_V1_ROUTES.status) as Promise<{
      data: StatusResponse; elapsedMs: number;
    }>;
  }

  private async postPoll<T>(
    path: string,
    body: Record<string, unknown>,
    withCallId: (b: Record<string, unknown>, id: string) => Record<string, unknown>,
    useSecure = false,
  ): Promise<{ data: DoneOrDenied<T>; elapsedMs: number }> {
    let out = await this.req<VerbOutcome<T>>('POST', path, body, true, useSecure);
    for (
      let i = 0;
      out.data.status === 'running' && 'call_id' in out.data && out.data.call_id;
      i++
    ) {
      if (this.pollMaxAttempts === undefined || this.pollIntervalMs === undefined) {
        throw new Error('polling_limits_not_configured');
      }
      if (i >= this.pollMaxAttempts) {
        break;
      }
      if (this.pollIntervalMs > 0) {
        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }
      const next = await this.req<VerbOutcome<T>>(
        'POST', path, withCallId(body, out.data.call_id), true, useSecure,
      );
      out = { data: next.data, elapsedMs: out.elapsedMs + next.elapsedMs };
    }
    if (out.data.status === 'running') {
      throw new Error(`engine_async_unfinished:${path}:${out.data.call_id}`);
    }
    return out as { data: DoneOrDenied<T>; elapsedMs: number };
  }

  private postVerb<T>(
    path: string,
    body: VerbListRequest | VerbReadRequest | VerbSearchRequest | VerbAnswerRequest,
    useSecure = false,
  ) {
    return this.postPoll<T>(
      path,
      body as unknown as Record<string, unknown>,
      (b, call_id) => ({ ...b, input: { ...(b.input as Record<string, unknown>), call_id } }),
      useSecure,
    );
  }

  list(input: ListInput, turn: TurnFacts, useSecure = false) {
    return this.postVerb<ListResult>(ENGINE_V1_ROUTES.verbList, { input, turn }, useSecure);
  }

  answer(input: AnswerInput, turn: TurnFacts, useSecure = false) {
    return this.postVerb<AnswerResult>(ENGINE_V1_ROUTES.verbAnswer, { input, turn }, useSecure);
  }

  manage(operation: ManageOperation, turn: TurnFacts, useSecure = false) {
    const body: ManageRequest = { operation, turn };
    return this.postPoll<ManageResult>(
      ENGINE_V1_ROUTES.manage,
      body as unknown as Record<string, unknown>,
      (b, call_id) => ({ ...b, call_id }),
      useSecure,
    );
  }

  private async paged<
    T extends { readonly next_cursor?: string | null },
    I extends { cursor?: string },
  >(
    path: string, input: I, turn: TurnFacts, paginate: boolean,
    merge: (a: T, n: T) => T, useSecure = false,
  ): Promise<{ data: DoneOrDenied<T>; elapsedMs: number; pages: number }> {
    const first = await this.postVerb<T>(
      path, { input, turn } as VerbReadRequest | VerbSearchRequest, useSecure,
    );
    if (!paginate || first.data.status !== 'done' || !first.data.next_cursor) {
      return { ...first, pages: 1 };
    }
    const seen = new Set<string>(input.cursor ? [input.cursor] : []);
    let acc = first.data;
    let elapsedMs = first.elapsedMs;
    let pages = 1;
    let cursor: string | null | undefined = acc.next_cursor;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const next = await this.postVerb<T>(
        path,
        { input: { ...input, cursor }, turn } as VerbReadRequest | VerbSearchRequest,
        useSecure,
      );
      elapsedMs += next.elapsedMs;
      pages++;
      if (next.data.status !== 'done') {
        break;
      }
      acc = { ...acc, ...merge(acc, next.data) };
      cursor = next.data.next_cursor;
    }
    return { data: acc, elapsedMs, pages };
  }

  read(input: ReadInput, turn: TurnFacts, opts: { paginate?: boolean; useSecure?: boolean } = {}) {
    return this.paged<ReadResult, ReadInput>(
      ENGINE_V1_ROUTES.verbRead, input, turn, opts.paginate === true,
      (a, n) => ({
        ...a,
        items: [...a.items, ...n.items],
        ...(a.messages || n.messages
          ? { messages: [...(a.messages ?? []), ...(n.messages ?? [])] as FormattedMessage[] }
          : {}),
        next_cursor: n.next_cursor,
      }),
      opts.useSecure === true,
    );
  }

  search(
    input: SearchInput, turn: TurnFacts, opts: { paginate?: boolean; useSecure?: boolean } = {},
  ) {
    return this.paged<SearchResult, SearchInput>(
      ENGINE_V1_ROUTES.verbSearch, input, turn, opts.paginate === true,
      (a, n) => ({
        ...a,
        hits: [...a.hits, ...n.hits],
        pool_capped: a.pool_capped || n.pool_capped,
        next_cursor: n.next_cursor,
      }),
      opts.useSecure === true,
    );
  }
}
