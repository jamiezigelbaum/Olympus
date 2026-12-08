/**
 * Structure-only declarative ask grader (Plan §14, Fable ruling 8 Dec):
 * scores IDs, senders & from_me, citations & whole-token spans against the
 * archive's own manifest texts, cut-short markers, exact counts, and gate
 * outcomes. Never reads answer prose; every check is pass | fail | not_graded.
 */
import type {
  ItemFilter, ListGroupBy, ListKind, ListSort, MediaKind, ReadOrder, SearchSort, TotalMatching,
} from '../../packages/memory-core/src/types.ts';
import type { CheckSpec, FollowUpSpec, ToolName, TurnContext } from '../archive/asks.ts';
import type { ExpectedMessageSender } from '../archive/world.ts';
import { buildTurn, type EngineClient } from './engine-client.ts';

export type CheckStatus = 'pass' | 'fail' | 'not_graded';
export interface StatusCounts { pass: number; fail: number; not_graded: number; }
export interface StepRanks {
  fts?: number | null; vector?: number | null; merge?: number | null; rerank?: number | null;
}
export type TargetItemState =
  | 'live' | 'superseded' | 'deleted' | 'ready' | 'pending'
  | 'failed' | 'skipped' | 'denied' | 'approval_required';

export const VALID_TOOLS: ReadonlySet<ToolName> = new Set([
  'olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer', 'olympus_manage',
]);
export const VALID_CHECK_KINDS: ReadonlySet<CheckSpec['kind']> = new Set([
  'first_tool', 'ids_exact_set', 'ids_exact_sequence', 'cites_items',
  'cut_short_honest', 'counts_exact', 'gate_outcome',
]);
export const VALID_TURN_CONTEXTS: ReadonlySet<TurnContext> = new Set([
  'owner', 'group', 'other_sender', 'background', 'pre_approval', 'secure_agent',
]);
export const VALID_FILTER_KEYS: ReadonlySet<string> = new Set([
  'source', 'account_id', 'conversation_id', 'conversation_query', 'folder', 'person', 'author',
  'from_me', 'parent_item_id', 'has_attachment', 'media_kind', 'date_field', 'after', 'before',
]);
export const VALID_MEDIA_KINDS: ReadonlySet<string> = new Set([
  'text', 'audio', 'image', 'document', 'bookmark', 'email', 'video',
]);
export const VALID_TARGET_STATES: ReadonlySet<string> = new Set([
  'live', 'superseded', 'deleted', 'ready', 'pending',
  'failed', 'skipped', 'denied', 'approval_required',
]);

export interface AskSpec {
  id: string; question: string; language: string; expected_first_tool: ToolName;
  checks: readonly CheckSpec[]; level: 0 | 10 | 30; held_out?: boolean; // number-ok: levels
  builder_readable?: boolean; status?: 'open' | 'kept'; turn_context?: TurnContext;
  filter?: ItemFilter; conversation_id?: string; deep_read?: boolean;
  item_ids?: readonly string[]; search_sort?: SearchSort; list_sort?: ListSort;
  read_order?: ReadOrder; list_kind?: ListKind; group_by?: ListGroupBy; limit?: number;
  cursor?: string; paginate?: boolean; follow_up?: FollowUpSpec;
  draft_ref?: number | string; batch?: number; category?: 'ask' | 'machinery_check'; kind?: string;
}
export interface CitedSpan { item_id: string; start_char: number; end_char: number; }
export interface NormalizedReply {
  first_tool: ToolName | null; ids: readonly string[];
  senders: readonly ExpectedMessageSender[]; citations: readonly CitedSpan[];
  exact_count?: number | null; counts?: Readonly<Record<string, number>>;
  denied_code?: string | null; approval_required?: boolean; pool_capped?: boolean;
  next_cursor?: string | null; total_matching?: TotalMatching;
  deep_read_truncated?: boolean; truncated_at_turn_cap?: boolean;
}
export interface CheckOutcome { kind: CheckSpec['kind']; status: CheckStatus; }
export interface AskGradeResult {
  id: string; status: 'open' | 'kept'; held_out: boolean;
  evidence: CheckStatus; answer: CheckStatus; first_tool_status: CheckStatus;
  question_word_count: number; language: string;
  expected_first_tool: ToolName; tool_used: ToolName | null;
  filters_passed: Record<string, boolean>;
  target_item_kind: MediaKind | null; target_item_length: number | null;
  target_item_state: TargetItemState | null; ranks: StepRanks | null; elapsed_ms: number;
  checks?: CheckOutcome[]; pages?: number; followup_evidence?: CheckStatus;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const round2 = (v: number): number => Math.round(v * 100) / 100; // number-ok: 2 decimals

function req(ok: unknown, msg: string): void {
  if (!ok) {
    throw new Error(msg);
  }
}

function onlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, ctx: string): void {
  for (const k of Object.keys(obj)) {
    req(allowed.has(k), `asks_loader_unknown_field:${ctx}.${k}`);
  }
}

function strList(v: unknown, ctx: string, allowEmpty = false): string[] {
  req(Array.isArray(v) && (allowEmpty || v.length > 0), `asks_loader_invalid_field:${ctx}`);
  req((v as unknown[]).every(isStr), `asks_loader_invalid_field:${ctx}`);
  return v as string[];
}

const SENDER_KEYS = new Set(['item_id', 'display_name', 'is_from_me']);
function checkSenders(v: unknown, ctx: string): void {
  req(Array.isArray(v) && v.length > 0, `asks_loader_invalid_field:${ctx}`);
  (v as unknown[]).forEach((s, i) => {
    req(isObj(s), `asks_loader_invalid_field:${ctx}[${i}]`);
    onlyKeys(s as Record<string, unknown>, SENDER_KEYS, `${ctx}[${i}]`);
    const o = s as Record<string, unknown>;
    const okSender = isStr(o.item_id) && isStr(o.display_name) && typeof o.is_from_me === 'boolean';
    req(okSender, `${ctx}[${i}]`);
  });
}

const CHECK_KEYS: Record<CheckSpec['kind'], ReadonlySet<string>> = {
  first_tool: new Set(['kind', 'expected']),
  ids_exact_set: new Set(['kind', 'expected', 'senders']),
  ids_exact_sequence: new Set(['kind', 'expected', 'senders']),
  cites_items: new Set(['kind', 'expected', 'fact', 'item_facts']),
  cut_short_honest: new Set(['kind', 'expected_all']),
  counts_exact: new Set(['kind', 'total', 'buckets']),
  gate_outcome: new Set(['kind', 'expected']),
};

export function validateChecks(checks: unknown, ctx: string): CheckSpec[] {
  req(Array.isArray(checks) && checks.length > 0, `asks_loader_no_checks:${ctx}`);
  (checks as unknown[]).forEach((c, i) => {
    const p = `${ctx}.checks[${i}]`;
    const validKind =
      isObj(c) && isStr(c.kind) && VALID_CHECK_KINDS.has(c.kind as CheckSpec['kind']);
    req(validKind, `asks_loader_unknown_check:${p}`);
    const obj = c as Record<string, unknown>;
    const kind = obj.kind as CheckSpec['kind'];
    onlyKeys(obj, CHECK_KEYS[kind], p);
    if (kind === 'first_tool') {
      req(VALID_TOOLS.has(obj.expected as ToolName), `asks_loader_missing_field:${p}.expected`);
    } else if (kind === 'ids_exact_set' || kind === 'ids_exact_sequence') {
      strList(obj.expected, `${p}.expected`, kind === 'ids_exact_set');
      if (obj.senders !== undefined) {
        checkSenders(obj.senders, `${p}.senders`);
      }
    } else if (kind === 'cites_items') {
      const exp = new Set(strList(obj.expected, `${p}.expected`, false));
      req(obj.fact === undefined || isStr(obj.fact), `asks_loader_invalid_field:${p}.fact`);
      if (obj.item_facts !== undefined) {
        req(isObj(obj.item_facts) && Object.keys(obj.item_facts).length > 0, `${p}.item_facts`);
        for (const [k, val] of Object.entries(obj.item_facts as Record<string, unknown>)) {
          req(exp.has(k), `asks_loader_invalid_field:${p}.item_facts.${k}`);
          if (typeof val === 'string') {
            req(isStr(val), `asks_loader_invalid_field:${p}.item_facts.${k}`);
          } else {
            strList(val, `${p}.item_facts.${k}`, false);
          }
        }
      }
    } else if (kind === 'cut_short_honest') {
      if (obj.expected_all !== undefined) {
        strList(obj.expected_all, `${p}.expected_all`, false);
      }
    } else if (kind === 'counts_exact') {
      req(isInt(obj.total), `asks_loader_missing_field:${p}.total`);
      if (obj.buckets !== undefined) {
        req(isObj(obj.buckets) && Object.keys(obj.buckets).length > 0, `${p}.buckets`);
        for (const [k, val] of Object.entries(obj.buckets as Record<string, unknown>)) {
          req(isStr(k) && isInt(val), `asks_loader_invalid_field:${p}.buckets.${k}`);
        }
      }
    } else {
      req(obj.expected === 'forbidden' || obj.expected === 'approval_required', `${p}.expected`);
    }
  });
  return checks as CheckSpec[];
}

const TOP_KEYS = new Set(['schema_version', 'asks']);
const ASK_KEYS = new Set([
  'id', 'draft_ref', 'batch', 'category', 'kind', 'question', 'language', 'expected_first_tool',
  'checks', 'level', 'held_out', 'builder_readable', 'status', 'turn_context', 'filter',
  'conversation_id', 'deep_read', 'item_ids', 'search_sort', 'list_sort', 'read_order',
  'list_kind', 'group_by', 'limit', 'cursor', 'paginate', 'follow_up',
]);
const FOLLOWUP_KEYS = new Set([
  'question', 'expected_first_tool', 'filter', 'conversation_id',
  'deep_read', 'item_ids', 'pass_prior_ids', 'checks',
]);

export function loadAsks(raw: unknown): AskSpec[] {
  let list: unknown[] | null = null;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (isObj(raw)) {
    onlyKeys(raw, TOP_KEYS, 'root');
    list = Array.isArray(raw.asks) ? raw.asks : null;
  }
  req(list && list.length > 0, 'asks_loader_empty_list');
  const seen = new Set<string>();
  (list as unknown[]).forEach((item, i) => {
    req(isObj(item) && isStr(item.id), `asks_loader_invalid_ask:${i}`);
    const a = item as Record<string, unknown>;
    const id = a.id as string;
    req(!seen.has(id), `asks_loader_duplicate_id:${id}`);
    seen.add(id);
    onlyKeys(a, ASK_KEYS, id);
    req(isStr(a.question) && isStr(a.language), `asks_loader_missing_field:${id}`);
    req(VALID_TOOLS.has(a.expected_first_tool as ToolName), `asks_loader_invalid_tool:${id}`);
    const okLevel = a.level === 0 || a.level === 10 || a.level === 30; // number-ok: v2 levels
    req(okLevel, `asks_loader_invalid_level:${id}`);
    const okTurn = a.turn_context === undefined ||
      VALID_TURN_CONTEXTS.has(a.turn_context as TurnContext);
    req(okTurn, id);
    if (a.filter !== undefined) {
      req(isObj(a.filter), `asks_loader_invalid_filter:${id}`);
      onlyKeys(a.filter as Record<string, unknown>, VALID_FILTER_KEYS, `${id}.filter`);
    }
    validateChecks(a.checks, id);
    if (a.follow_up !== undefined) {
      req(isObj(a.follow_up), `asks_loader_invalid_followup:${id}`);
      const f = a.follow_up as Record<string, unknown>;
      onlyKeys(f, FOLLOWUP_KEYS, `${id}.follow_up`);
      const okFu = isStr(f.question) && VALID_TOOLS.has(f.expected_first_tool as ToolName);
      req(okFu, `${id}.follow_up`);
      if (f.filter !== undefined) {
        req(isObj(f.filter), `${id}.follow_up.filter`);
        onlyKeys(f.filter as Record<string, unknown>, VALID_FILTER_KEYS, `${id}.follow_up.filter`);
      }
      validateChecks(f.checks, `${id}.follow_up`);
    }
  });
  return list as AskSpec[];
}

const TX_ROW_KEYS = new Set(['ask_id', 'first_tool', 'tool_calls']);
const TX_ENTRY_KEYS = new Set(['first_tool', 'tool_calls']);
export function loadTranscript(raw: unknown): Record<string, ToolName> {
  const out: Record<string, ToolName> = {};
  const pull = (rec: Record<string, unknown>, ctx: string): ToolName => {
    const t = rec.first_tool ?? (Array.isArray(rec.tool_calls) ? rec.tool_calls[0] : undefined);
    req(VALID_TOOLS.has(t as ToolName), `transcript_invalid_tool:${ctx}`);
    return t as ToolName;
  };
  if (Array.isArray(raw)) {
    raw.forEach((r, i) => {
      req(isObj(r) && isStr(r.ask_id), `transcript_invalid_row:${i}`);
      const row = r as Record<string, unknown>;
      onlyKeys(row, TX_ROW_KEYS, `row[${i}]`);
      out[row.ask_id as string] = pull(row, String(i));
    });
    return out;
  }
  req(isObj(raw), 'transcript_invalid_root');
  const root = raw as Record<string, unknown>;
  const map = 'transcript' in root && isObj(root.transcript) ? root.transcript : root;
  for (const [id, entry] of Object.entries(map)) {
    req(isStr(id) && isObj(entry), `transcript_invalid_entry:${id}`);
    onlyKeys(entry as Record<string, unknown>, TX_ENTRY_KEYS, id);
    out[id] = pull(entry as Record<string, unknown>, id);
  }
  return out;
}

export const normalizeFactText = (s: string): string =>
  s.normalize('NFC').replace(/(?<=\d),(?=\d)/g, '').replace(/\s+/g, ' ').trim();

function buildTokenRegex(token: string): RegExp | null {
  const norm = normalizeFactText(token);
  if (!norm) {
    return null;
  }
  let pat = '';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i]!;
    if (ch === ' ') {
      pat += '\\s+';
    } else {
      pat += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (/\d/.test(ch) && i + 1 < norm.length && /\d/.test(norm[i + 1]!)) {
        pat += ',?';
      }
    }
  }
  const lead = /^\d/.test(norm)
    ? '(?<![\\p{L}\\p{N}_])(?<!\\d\\.)(?<!\\d,)(?<!-)'
    : /^[\p{L}\p{N}_]/u.test(norm) ? '(?<![\\p{L}\\p{N}_])' : '';
  const trail = /^https?:\/\//i.test(norm)
    ? '(?![A-Za-z0-9_/?#&=%-])(?!\\.[A-Za-z0-9])'
    : /\d$/.test(norm)
      ? '(?![\\p{L}\\p{N}_])(?!\\.\\d)(?!,\\d)'
      : /[\p{L}\p{N}_]$/u.test(norm) ? '(?![\\p{L}\\p{N}_])' : '';
  return new RegExp(`${lead}${pat}${trail}`, 'gu');
}

export const isValidSpan = (cit: CitedSpan, body: string): boolean =>
  Number.isInteger(cit.start_char) && Number.isInteger(cit.end_char) &&
  cit.start_char >= 0 && cit.end_char > cit.start_char && cit.end_char <= body.length;

export function matchesTokenInSpan(
  body: string, start: number, end: number, token: string,
): boolean {
  if (!isValidSpan({ item_id: '', start_char: start, end_char: end }, body)) {
    return false;
  }
  const re = buildTokenRegex(token);
  if (!re) {
    return false;
  }
  for (const m of body.matchAll(re)) {
    const mStart = m.index ?? -1;
    if (mStart >= start && mStart + m[0].length <= end) {
      return true;
    }
  }
  return false;
}

function sendersOk(
  expected: readonly ExpectedMessageSender[],
  actual: readonly ExpectedMessageSender[],
  ordered: boolean,
): boolean {
  if (actual.length !== expected.length) {
    return false;
  }
  if (ordered) {
    return expected.every((e, i) =>
      actual[i]?.item_id === e.item_id && actual[i]?.display_name === e.display_name &&
      actual[i]?.is_from_me === e.is_from_me,
    );
  }
  const byId = new Map(actual.map((s) => [s.item_id, s]));
  return expected.every((e) => {
    const a = byId.get(e.item_id);
    return a !== undefined && a.display_name === e.display_name && a.is_from_me === e.is_from_me;
  });
}

function scoreCites(
  c: Extract<CheckSpec, { kind: 'cites_items' }>,
  citations: readonly CitedSpan[],
  itemTexts: Readonly<Record<string, string>>,
): CheckStatus {
  if (!citations.length) {
    return 'fail';
  }
  for (const cit of citations) {
    const body = itemTexts[cit.item_id];
    if (body === undefined || !isValidSpan(cit, body)) {
      return 'fail';
    }
  }
  const ok = c.expected.every((id) => {
    const body = itemTexts[id];
    if (body === undefined) {
      return false;
    }
    const cits = citations.filter((cit) => cit.item_id === id);
    if (!cits.length) {
      return false;
    }
    const need = c.item_facts?.[id] ?? c.fact;
    const toks = need === undefined ? [] : Array.isArray(need) ? need : [need];
    if (!toks.length) {
      return cits.some((cit) => body.slice(cit.start_char, cit.end_char).trim().length > 0);
    }
    return toks.every((t) =>
      cits.some((cit) => matchesTokenInSpan(body, cit.start_char, cit.end_char, t)),
    );
  });
  return ok ? 'pass' : 'fail';
}

export function scoreChecks(
  checks: readonly CheckSpec[],
  reply: NormalizedReply,
  itemTexts: Readonly<Record<string, string>> = {},
): CheckOutcome[] {
  validateChecks(checks, 'scoreChecks');
  const idSet = new Set(reply.ids);
  const uniq = reply.ids.length === idSet.size;
  return checks.map((c): CheckOutcome => {
    if (c.kind === 'first_tool') {
      const status: CheckStatus =
        reply.first_tool === null
          ? 'not_graded'
          : reply.first_tool === c.expected ? 'pass' : 'fail';
      return { kind: c.kind, status };
    }
    if (c.kind === 'ids_exact_set' || c.kind === 'ids_exact_sequence') {
      const ord = c.kind === 'ids_exact_sequence';
      const idsMatch = ord
        ? c.expected.every((id, i) => reply.ids[i] === id)
        : c.expected.every((id) => idSet.has(id));
      const okIds = uniq && reply.ids.length === c.expected.length && idsMatch;
      const okS = !c.senders || sendersOk(c.senders, reply.senders, ord);
      return { kind: c.kind, status: okIds && okS ? 'pass' : 'fail' };
    }
    if (c.kind === 'cites_items') {
      return { kind: c.kind, status: scoreCites(c, reply.citations, itemTexts) };
    }
    if (c.kind === 'cut_short_honest') {
      const marked =
        reply.pool_capped === true || Boolean(reply.next_cursor) ||
        (typeof reply.total_matching === 'string' && reply.total_matching.endsWith('+')) ||
        (typeof reply.total_matching === 'number' && reply.total_matching > reply.ids.length) ||
        reply.deep_read_truncated === true || reply.truncated_at_turn_cap === true;
      if (!c.expected_all) {
        return { kind: c.kind, status: marked ? 'pass' : 'fail' };
      }
      const allow = new Set(c.expected_all);
      const ok = uniq && reply.ids.every((id) => allow.has(id)) &&
        (reply.ids.length === c.expected_all.length || (reply.ids.length > 0 && marked));
      return { kind: c.kind, status: ok ? 'pass' : 'fail' };
    }
    if (c.kind === 'counts_exact') {
      const actual = reply.counts ?? {};
      const expKeys = c.buckets ? Object.keys(c.buckets) : [];
      const okB = !c.buckets || (Object.keys(actual).length === expKeys.length &&
        expKeys.every((k) => actual[k] === c.buckets![k]));
      return { kind: c.kind, status: reply.exact_count === c.total && okB ? 'pass' : 'fail' };
    }
    const ok = c.expected === 'forbidden'
      ? reply.denied_code === 'forbidden' && reply.ids.length === 0
      : reply.approval_required === true && reply.ids.length === 0;
    return { kind: c.kind, status: ok ? 'pass' : 'fail' };
  });
}

export function summarizeEvidence(outcomes: readonly CheckOutcome[]): CheckStatus {
  if (outcomes.some((o) => o.status === 'fail')) {
    return 'fail';
  }
  return outcomes.some((o) => o.status === 'pass') ? 'pass' : 'not_graded';
}

interface ExecOut {
  reply: NormalizedReply; firstKind: MediaKind | null;
  firstLen: number | null; state: TargetItemState | null; pages: number; elapsedMs: number;
}

const validApprovalRef = (v: unknown): boolean =>
  isObj(v) && isStr(v.approval_id) && isStr(v.approval_url) &&
  typeof v.expires_at === 'number' && Number.isFinite(v.expires_at) && v.expires_at > 0 &&
  isStr(v.summary);

const deniedOut = (
  firstTool: ToolName | null, code: string, elapsedMs: number, pages = 1,
): ExecOut => ({
  reply: { first_tool: firstTool, ids: [], senders: [], citations: [], denied_code: code },
  firstKind: null, firstLen: null, state: 'denied', pages, elapsedMs,
});

function optFields(pairs: ReadonlyArray<readonly [string, unknown]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of pairs) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

async function execTool(
  client: EngineClient,
  tool: ToolName,
  firstTool: ToolName | null,
  p: Partial<AskSpec> & { id: string; question: string },
): Promise<ExecOut> {
  const ctx = p.turn_context ?? 'owner';
  const turn = buildTurn(ctx, p.id);
  const useSec = ctx === 'secure_agent';
  if (tool === 'olympus_search') {
    const inp = {
      query: p.question,
      ...optFields([
        ['filter', p.filter], ['sort', p.search_sort], ['limit', p.limit], ['cursor', p.cursor],
      ]),
    };
    const r = await client.search(inp, turn, { paginate: p.paginate === true, useSecure: useSec });
    if (r.data.status === 'denied') {
      return deniedOut(firstTool, r.data.error.code, r.elapsedMs, r.pages);
    }
    const h0 = r.data.hits[0];
    return {
      reply: {
        first_tool: firstTool,
        ids: r.data.hits.map((h) => h.item_id),
        senders: r.data.hits.filter((h) => h.sender !== null).map((h) => ({
          item_id: h.item_id,
          display_name: h.sender!.display_name,
          is_from_me: h.sender!.is_from_me,
        })),
        citations: r.data.hits.map((h) => ({
          item_id: h.span.item_id, start_char: h.span.start_char, end_char: h.span.end_char,
        })),
        pool_capped: r.data.pool_capped, next_cursor: r.data.next_cursor ?? null,
        total_matching: r.data.total_matching,
      },
      firstKind: h0 && VALID_MEDIA_KINDS.has(h0.media_kind) ? h0.media_kind : null,
      firstLen: h0?.snippet?.length ?? null, state: h0 ? 'live' : null,
      pages: r.pages, elapsedMs: r.elapsedMs,
    };
  }
  if (tool === 'olympus_read') {
    const inp = optFields([
      ['item_ids', p.item_ids?.length ? p.item_ids : undefined],
      ['filter', p.item_ids?.length ? undefined : p.filter],
      ['conversation_id', p.conversation_id], ['order', p.read_order], ['cursor', p.cursor],
    ]);
    const r = await client.read(inp, turn, { paginate: p.paginate === true, useSecure: useSec });
    if (r.data.status === 'denied') {
      return deniedOut(firstTool, r.data.error.code, r.elapsedMs, r.pages);
    }
    const msgs = r.data.messages ?? [];
    const its = r.data.items;
    const apReq = validApprovalRef(r.data.approval_required);
    return {
      reply: {
        first_tool: firstTool,
        ids: msgs.length ? msgs.map((m) => m.item_id) : its.map((i) => i.item_id),
        senders: msgs.length
          ? msgs.map((m) => ({
              item_id: m.item_id,
              display_name: m.sender.display_name,
              is_from_me: m.sender.is_from_me,
            }))
          : its.filter((i) => i.sender !== null).map((i) => ({
              item_id: i.item_id,
              display_name: i.sender!.display_name,
              is_from_me: i.sender!.is_from_me,
            })),
        citations: its.map((i) => ({
          item_id: i.item_id, start_char: i.start_char, end_char: i.end_char,
        })),
        approval_required: apReq, denied_code: r.data.denied_reason ?? null,
        next_cursor: r.data.next_cursor ?? null,
      },
      firstKind: its[0] && VALID_MEDIA_KINDS.has(its[0].media_kind)
        ? its[0].media_kind : msgs.length ? 'text' : null,
      firstLen: its[0]?.total_chars ?? msgs[0]?.text?.length ?? null,
      state: apReq ? 'approval_required' : its[0] || msgs[0] ? 'live' : null,
      pages: r.pages, elapsedMs: r.elapsedMs,
    };
  }
  if (tool === 'olympus_list') {
    const inp = {
      ...(p.filter ?? {}),
      ...optFields([
        ['kind', p.list_kind], ['group_by', p.group_by], ['sort', p.list_sort],
        ['limit', p.limit], ['cursor', p.cursor],
      ]),
    };
    const r = await client.list(inp, turn, useSec);
    if (r.data.status === 'denied') {
      return deniedOut(firstTool, r.data.error.code, r.elapsedMs);
    }
    const its = r.data.items ?? [];
    const convs = r.data.conversations ?? [];
    const counts = r.data.counts
      ? Object.fromEntries(r.data.counts.map((c) => [c.label, c.count])) : undefined;
    const totalMatch = typeof r.data.total_matching === 'number' ? r.data.total_matching : null;
    const exactCount = r.data.exact_count ?? totalMatch;
    return {
      reply: {
        first_tool: firstTool,
        ids: convs.length ? convs.map((c) => c.conversation_id) : its.map((i) => i.item_id),
        senders: its.filter((i) => i.sender !== null).map((i) => ({
          item_id: i.item_id,
          display_name: i.sender!.display_name,
          is_from_me: i.sender!.is_from_me,
        })),
        citations: [], exact_count: exactCount, counts,
        next_cursor: r.data.next_cursor, total_matching: r.data.total_matching,
      },
      firstKind: its[0] && VALID_MEDIA_KINDS.has(its[0].media_kind) ? its[0].media_kind : null,
      firstLen: its[0]?.preview?.length ?? null,
      state: its[0] && VALID_TARGET_STATES.has(its[0].extract_status)
        ? its[0].extract_status
        : null,
      pages: 1, elapsedMs: r.elapsedMs,
    };
  }
  if (tool === 'olympus_answer') {
    const inp = {
      question: p.question,
      ...optFields([
        ['item_ids', p.item_ids?.length ? p.item_ids : undefined], ['filter', p.filter],
        ['conversation_id', p.conversation_id], ['deep_read', p.deep_read],
      ]),
    };
    const r = await client.answer(inp, turn, useSec);
    if (r.data.status === 'denied') {
      return deniedOut(firstTool, r.data.error.code, r.elapsedMs);
    }
    const apReq = validApprovalRef(r.data.approval_required);
    const citations = r.data.citations.map((c) => ({
      item_id: c.item_id, start_char: c.start_char, end_char: c.end_char,
    }));
    return {
      reply: {
        first_tool: firstTool, ids: citations.map((c) => c.item_id), senders: [], citations,
        approval_required: apReq, deep_read_truncated: r.data.coverage?.deep_read_truncated,
        truncated_at_turn_cap: r.data.truncated_at_turn_cap,
      },
      firstKind: null, firstLen: r.data.answer.length,
      state: apReq ? 'approval_required' : citations.length ? 'live' : null,
      pages: 1, elapsedMs: r.elapsedMs,
    };
  }
  const r = await client.manage(
    {
      action: 'privacy', op: 'set_item_level', level: 0,
      ...(p.item_ids?.[0] ? { item_id: p.item_ids[0] } : {}),
    },
    turn, useSec,
  );
  if (r.data.status === 'denied') {
    return deniedOut(firstTool, r.data.error.code, r.elapsedMs);
  }
  const apReq = 'approval_required' in r.data && validApprovalRef(r.data.approval_required);
  return {
    reply: {
      first_tool: firstTool, ids: [], senders: [], citations: [], approval_required: apReq,
    },
    firstKind: null, firstLen: null, state: apReq ? 'approval_required' : null,
    pages: 1, elapsedMs: r.elapsedMs,
  };
}

export async function gradeAsks(
  client: EngineClient,
  asks: readonly AskSpec[],
  opts: {
    itemTexts?: Readonly<Record<string, string>>;
    transcript?: Readonly<Record<string, ToolName>>;
  } = {},
): Promise<AskGradeResult[]> {
  const itemTexts = opts.itemTexts ?? {};
  const transcript = opts.transcript ?? {};
  const out: AskGradeResult[] = [];
  for (const ask of loadAsks(asks)) {
    const restricted = ask.held_out === true || ask.builder_readable !== true;
    const toolUsed = transcript[ask.id] ?? null;
    const res = await execTool(client, ask.expected_first_tool, toolUsed, ask);
    let elapsedMs = res.elapsedMs;
    const outcomes = scoreChecks(ask.checks, res.reply, itemTexts);
    let evidence = summarizeEvidence(outcomes);
    const ftCheck = outcomes.find((o) => o.kind === 'first_tool');
    const firstToolStatus: CheckStatus = ftCheck
      ? ftCheck.status
      : toolUsed === null
        ? 'not_graded'
        : toolUsed === ask.expected_first_tool ? 'pass' : 'fail';
    let followupEvidence: CheckStatus | undefined;
    if (ask.follow_up) {
      const f = ask.follow_up;
      const fuTool = transcript[`${ask.id}:followup`] ?? null;
      const fRes = await execTool(client, f.expected_first_tool, fuTool, {
        id: `${ask.id}:followup`, question: f.question, turn_context: ask.turn_context,
        filter: f.filter, conversation_id: f.conversation_id, deep_read: f.deep_read,
        item_ids: f.pass_prior_ids ? res.reply.ids : f.item_ids,
      });
      elapsedMs += fRes.elapsedMs;
      followupEvidence = summarizeEvidence(scoreChecks(f.checks, fRes.reply, itemTexts));
      if (followupEvidence === 'fail') {
        evidence = 'fail';
      } else if (evidence !== 'fail' && followupEvidence === 'not_graded') {
        evidence = 'not_graded';
      }
    }
    const filters_passed: Record<string, boolean> = Object.fromEntries(
      Object.keys(ask.filter ?? {}).sort().map((k) => [k, true]),
    );
    const words = ask.question.trim() ? ask.question.trim().split(/\s+/).length : 0;
    const base: AskGradeResult = {
      id: ask.id, status: ask.status ?? 'kept', held_out: restricted,
      evidence, answer: 'not_graded', first_tool_status: firstToolStatus,
      question_word_count: words, language: ask.language,
      expected_first_tool: ask.expected_first_tool, tool_used: toolUsed, filters_passed,
      target_item_kind: res.firstKind, target_item_length: res.firstLen,
      target_item_state: res.state, ranks: null, elapsed_ms: round2(elapsedMs),
    };
    out.push(
      restricted
        ? base
        : {
            ...base, checks: outcomes,
            ...(res.pages > 1 ? { pages: res.pages } : {}),
            ...(followupEvidence !== undefined ? { followup_evidence: followupEvidence } : {}),
          },
    );
  }
  return out;
}
