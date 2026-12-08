/**
 * Unified declarative ask grader (Plan §14): one closed set of checks scored by
 * `scoreChecks`, one fact normalization function, citation span verification,
 * structural-only held-out rows, and zero model-grader paths.
 */
import type { AnswerCitation, FormattedMessage, ItemFilter, ListGroupBy, ListKind, ListSort, ReadOrder, SearchSort, TotalMatching } from '../../packages/memory-core/src/types.ts';
import type { CheckSpec, FollowUpSpec, ToolName } from '../archive/asks.ts';
import { round } from '../m0/lib/stats.ts';
import { buildTurn, type EngineClient, type GraderMeta, type StepRanks } from './engine-client.ts';

export const VALID_TOOLS: ReadonlySet<ToolName> = new Set(['olympus_list', 'olympus_read', 'olympus_search', 'olympus_answer', 'olympus_manage']);
export const VALID_CHECK_KINDS = new Set<CheckSpec['kind']>(['first_tool', 'ids_exact_set', 'ids_exact_sequence', 'fact_exact', 'answer_states', 'answer_rejects', 'cut_short_honest', 'cites_items']);
export interface AskSpec { id: string; question: string; language: string; expected_first_tool: ToolName; checks: readonly CheckSpec[]; level: 0 | 10 | 30; held_out?: boolean; builder_readable?: boolean; status?: 'open' | 'kept'; turn_context?: string; filter?: ItemFilter; conversation_id?: string; deep_read?: boolean; item_ids?: readonly string[]; search_sort?: SearchSort; list_sort?: ListSort; read_order?: ReadOrder; list_kind?: ListKind; group_by?: ListGroupBy; limit?: number; cursor?: string; paginate?: boolean; follow_up?: FollowUpSpec; } // number-ok: v2 privacy levels
export interface NormalizedReply { first_tool: ToolName | null; ids: readonly string[]; messages: readonly FormattedMessage[]; text: string; answer_text: string | null; citations: readonly AnswerCitation[]; pool_capped?: boolean; next_cursor?: string | null; total_matching?: TotalMatching; deep_read_truncated?: boolean; truncated_at_turn_cap?: boolean; }
export interface CheckOutcome { kind: CheckSpec['kind']; passed: boolean; }
export interface AskGradeResult { id: string; status: 'open' | 'kept'; held_out: boolean; passed: boolean; question_word_count: number; language: string; expected_first_tool: ToolName; tool_used: ToolName | null; tool_matched: boolean; filters_passed: Record<string, boolean>; target_item_kind: string | null; target_item_length: number | null; target_item_state: string | null; ranks: StepRanks | null; elapsed_ms: number; checks?: CheckOutcome[]; pages?: number; followup_passed?: boolean; }

export const normalizeFactText = (s: string): string => s.normalize('NFC').replace(/(?<=\d),(?=\d)/g, '').replace(/\s+/g, ' ').trim();
export function matchesExactFact(text: string, fact: string): boolean {
  const normFact = normalizeFactText(fact); if (!normFact) return false;
  const normText = normalizeFactText(text); const esc = normFact.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startsNum = /^\d/.test(normFact); const endsNum = /\d$/.test(normFact); const isUrl = /^https?:\/\//i.test(normFact);
  const lead = startsNum ? '(?<![\\p{L}\\p{N}_])(?<!\\d\\.)(?<!-)' : /^[\p{L}\p{N}_]/u.test(normFact) ? '(?<![\\p{L}\\p{N}_])' : '';
  const trail = isUrl ? '(?![A-Za-z0-9_/?#&=%-])(?!\\.[A-Za-z0-9])' : endsNum ? '(?![\\p{L}\\p{N}_])(?!\\.\\d)' : /[\p{L}\p{N}_]$/u.test(normFact) ? '(?![\\p{L}\\p{N}_])' : '';
  return new RegExp(`${lead}${esc}${trail}`, 'u').test(normText);
}
export function loadAsks(raw: unknown): AskSpec[] {
  const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' && Array.isArray((raw as { asks?: unknown }).asks) ? (raw as { asks: unknown[] }).asks : null);
  if (!list || !list.length) throw new Error('asks_loader_empty_list');
  const checkArr = (checks: unknown, ctx: string): void => { if (!Array.isArray(checks) || !checks.length) throw new Error(`asks_loader_no_checks:${ctx}`); for (const c of checks) if (!c || typeof c !== 'object' || !VALID_CHECK_KINDS.has((c as CheckSpec).kind)) throw new Error(`asks_loader_unknown_check:${ctx}`); };
  for (const a of list as AskSpec[]) {
    if (!a || typeof a.id !== 'string' || !VALID_TOOLS.has(a.expected_first_tool)) throw new Error(`asks_loader_invalid_ask:${String(a?.id)}`);
    checkArr(a.checks, a.id);
    if (a.follow_up) { if (!VALID_TOOLS.has(a.follow_up.expected_first_tool)) throw new Error(`asks_loader_invalid_followup_tool:${a.id}`); checkArr(a.follow_up.checks, `${a.id}:followup`); }
  }
  return list as AskSpec[];
}
export function scoreChecks(checks: readonly CheckSpec[], reply: NormalizedReply, itemTexts: Readonly<Record<string, string>> = {}): CheckOutcome[] {
  if (!checks.length) throw new Error('score_checks_empty');
  const idSet = new Set(reply.ids); const uniqueIds = reply.ids.length === idSet.size;
  return checks.map((c): CheckOutcome => {
    if (c.kind === 'first_tool') return { kind: c.kind, passed: reply.first_tool !== null && reply.first_tool === c.expected };
    if (c.kind === 'ids_exact_set') return { kind: c.kind, passed: uniqueIds && reply.ids.length === c.expected.length && c.expected.every((id) => idSet.has(id)) };
    if (c.kind === 'ids_exact_sequence') return { kind: c.kind, passed: uniqueIds && reply.ids.length === c.expected.length && c.expected.every((id, i) => reply.ids[i] === id) && (!c.senders || (reply.messages.length === c.senders.length && c.senders.every((s, i) => reply.messages[i]?.item_id === s.item_id && reply.messages[i]?.sender.display_name === s.display_name && reply.messages[i]?.sender.is_from_me === s.is_from_me))) };
    if (c.kind === 'fact_exact') { const vals = Array.isArray(c.expected) ? c.expected : [c.expected]; return { kind: c.kind, passed: vals.length > 0 && vals.every((v) => matchesExactFact(reply.text, v)) }; }
    if (c.kind === 'answer_states') return { kind: c.kind, passed: reply.answer_text !== null && reply.answer_text.trim().length > 0 && c.expected.length > 0 && c.expected.every((v) => matchesExactFact(reply.answer_text!, v)) };
    if (c.kind === 'answer_rejects') return { kind: c.kind, passed: reply.answer_text !== null && reply.answer_text.trim().length > 0 && c.expected.length > 0 && c.expected.every((v) => !matchesExactFact(reply.answer_text!, v)) };
    if (c.kind === 'cut_short_honest') {
      const marked = reply.pool_capped === true || Boolean(reply.next_cursor) || (typeof reply.total_matching === 'string' && reply.total_matching.endsWith('+')) || (typeof reply.total_matching === 'number' && reply.total_matching > reply.ids.length) || reply.deep_read_truncated === true || reply.truncated_at_turn_cap === true;
      if (!c.expected_all) return { kind: c.kind, passed: marked };
      const allow = new Set(c.expected_all); return { kind: c.kind, passed: uniqueIds && reply.ids.every((id) => allow.has(id)) && (reply.ids.length === c.expected_all.length || (reply.ids.length > 0 && marked)) };
    }
    if (c.kind === 'cites_items') {
      if (!c.expected.length || !reply.citations.length) return { kind: c.kind, passed: false };
      const validSpan = (cit: AnswerCitation, body: string): boolean => Number.isInteger(cit.start_char) && Number.isInteger(cit.end_char) && cit.start_char >= 0 && cit.end_char > cit.start_char && cit.end_char <= body.length;
      for (const cit of reply.citations) { const body = itemTexts[cit.item_id]; if (body !== undefined && !validSpan(cit, body)) return { kind: c.kind, passed: false }; }
      return { kind: c.kind, passed: c.expected.every((id) => { const body = itemTexts[id]; if (body === undefined) return false; const need = c.item_facts?.[id] ?? c.fact; return reply.citations.some((cit) => cit.item_id === id && validSpan(cit, body) && (need ? matchesExactFact(body.slice(cit.start_char, cit.end_char), need) : body.slice(cit.start_char, cit.end_char).trim().length > 0)); }) };
    }
    throw new Error(`unknown_check_kind:${String((c as { kind?: unknown }).kind)}`);
  });
}

interface ExecOut { reply: NormalizedReply; meta: GraderMeta; firstKind: string | null; firstLen: number | null; pages: number; elapsedMs: number; }
const deniedReply = (meta: GraderMeta, code: string, elapsedMs: number, pages = 1): ExecOut => ({ reply: { first_tool: meta.first_tool ?? null, ids: [], messages: [], text: code, answer_text: null, citations: [] }, meta, firstKind: null, firstLen: null, pages, elapsedMs });

async function execTool(client: EngineClient, tool: ToolName, p: { id: string; question: string; turn_context?: string; filter?: ItemFilter; conversation_id?: string; deep_read?: boolean; item_ids?: readonly string[]; search_sort?: SearchSort; list_sort?: ListSort; read_order?: ReadOrder; list_kind?: ListKind; group_by?: ListGroupBy; limit?: number; cursor?: string; paginate?: boolean }): Promise<ExecOut> {
  const turn = buildTurn(p.turn_context ?? 'owner', p.id);
  if (tool === 'olympus_search') {
    const r = await client.search({ query: p.question, ...(p.filter ? { filter: p.filter } : {}), ...(p.search_sort ? { sort: p.search_sort } : {}), ...(p.limit !== undefined ? { limit: p.limit } : {}), ...(p.cursor ? { cursor: p.cursor } : {}) }, turn, { paginate: p.paginate === true });
    if (r.data.status === 'denied') return deniedReply(r.data, r.data.error.code, r.elapsedMs, r.pages);
    const h0 = r.data.hits[0]; return { reply: { first_tool: r.data.first_tool ?? null, ids: r.data.hits.map((h) => h.item_id), messages: [], text: r.data.hits.map((h) => h.snippet ?? h.title ?? '').join('\n'), answer_text: null, citations: [], pool_capped: r.data.pool_capped, next_cursor: r.data.next_cursor ?? null, total_matching: r.data.total_matching }, meta: r.data, firstKind: h0?.media_kind ?? null, firstLen: h0?.snippet?.length ?? null, pages: r.pages, elapsedMs: r.elapsedMs };
  }
  if (tool === 'olympus_read') {
    const r = await client.read({ ...(p.item_ids?.length ? { item_ids: p.item_ids } : p.filter ? { filter: p.filter } : {}), ...(p.conversation_id ? { conversation_id: p.conversation_id } : {}), ...(p.read_order ? { order: p.read_order } : {}), ...(p.cursor ? { cursor: p.cursor } : {}) }, turn, { paginate: p.paginate === true });
    if (r.data.status === 'denied') return deniedReply(r.data, r.data.error.code, r.elapsedMs, r.pages);
    const msgs = r.data.messages ?? []; const its = r.data.items; const tag = r.data.approval_required ? 'approval_required' : r.data.denied_reason ?? '';
    return { reply: { first_tool: r.data.first_tool ?? null, ids: msgs.length ? msgs.map((m) => m.item_id) : its.map((i) => i.item_id), messages: msgs, text: [tag, ...(msgs.length ? msgs.map((m) => m.text ?? m.formatted_line ?? '') : its.map((i) => i.text ?? ''))].filter(Boolean).join('\n'), answer_text: null, citations: [], next_cursor: r.data.next_cursor ?? null }, meta: r.data, firstKind: its[0]?.media_kind ?? (msgs.length ? 'text' : null), firstLen: its[0]?.total_chars ?? msgs[0]?.text?.length ?? null, pages: r.pages, elapsedMs: r.elapsedMs };
  }
  if (tool === 'olympus_list') {
    const r = await client.list({ ...(p.filter ?? {}), ...(p.list_kind ? { kind: p.list_kind } : {}), ...(p.group_by ? { group_by: p.group_by } : {}), ...(p.list_sort ? { sort: p.list_sort } : {}), ...(p.limit !== undefined ? { limit: p.limit } : {}), ...(p.cursor ? { cursor: p.cursor } : {}) }, turn);
    if (r.data.status === 'denied') return deniedReply(r.data, r.data.error.code, r.elapsedMs);
    const its = r.data.items ?? []; const convs = r.data.conversations ?? []; const cnts = r.data.counts ?? []; const tot = r.data.exact_count ?? (typeof r.data.total_matching === 'number' ? r.data.total_matching : undefined);
    return { reply: { first_tool: r.data.first_tool ?? null, ids: convs.length ? convs.map((c) => c.conversation_id) : its.map((i) => i.item_id), messages: [], text: [...(tot !== undefined ? [`total=${tot}`] : []), ...cnts.map((c) => `${c.label}=${c.count}`), ...convs.map((c) => c.title), ...its.map((i) => i.preview ?? i.title ?? '')].filter(Boolean).join('\n'), answer_text: null, citations: [], next_cursor: r.data.next_cursor, total_matching: r.data.total_matching }, meta: r.data, firstKind: its[0]?.media_kind ?? null, firstLen: its[0]?.preview?.length ?? null, pages: 1, elapsedMs: r.elapsedMs };
  }
  if (tool === 'olympus_answer') {
    const r = await client.answer({ question: p.question, ...(p.item_ids?.length ? { item_ids: p.item_ids } : {}), ...(p.filter ? { filter: p.filter } : {}), ...(p.conversation_id ? { conversation_id: p.conversation_id } : {}), ...(p.deep_read !== undefined ? { deep_read: p.deep_read } : {}) }, turn);
    if (r.data.status === 'denied') return deniedReply(r.data, r.data.error.code, r.elapsedMs);
    return { reply: { first_tool: r.data.first_tool ?? null, ids: r.data.citations.map((c) => c.item_id), messages: [], text: [r.data.approval_required ? 'approval_required' : '', r.data.answer].filter(Boolean).join('\n'), answer_text: r.data.answer, citations: r.data.citations, deep_read_truncated: r.data.coverage?.deep_read_truncated, truncated_at_turn_cap: r.data.truncated_at_turn_cap }, meta: r.data, firstKind: null, firstLen: r.data.answer.length, pages: 1, elapsedMs: r.elapsedMs };
  }
  const r = await client.manage({ action: 'privacy', op: 'set_item_level', ...(p.item_ids?.[0] ? { item_id: p.item_ids[0] } : {}), level: 0 }, turn);
  return r.data.status === 'denied' ? deniedReply(r.data, r.data.error.code, r.elapsedMs) : { reply: { first_tool: r.data.first_tool ?? null, ids: [], messages: [], text: ['approval_required' in r.data && r.data.approval_required ? 'approval_required' : '', r.data.summary].filter(Boolean).join('\n'), answer_text: null, citations: [] }, meta: r.data, firstKind: null, firstLen: null, pages: 1, elapsedMs: r.elapsedMs };
}

async function fetchCitedTexts(client: EngineClient, checks: readonly CheckSpec[], reply: NormalizedReply, turnContext: string, sessionId: string): Promise<Record<string, string>> {
  if (!checks.some((c) => c.kind === 'cites_items') || !reply.citations.length) return {};
  const r = await client.read({ item_ids: [...new Set(reply.citations.map((c) => c.item_id))] }, buildTurn(turnContext, `${sessionId}:cite-verify`));
  return r.data.status === 'done' ? Object.fromEntries(r.data.items.filter((i) => typeof i.text === 'string').map((i) => [i.item_id, i.text!])) : {};
}
export async function gradeAsks(client: EngineClient, asks: readonly AskSpec[]): Promise<AskGradeResult[]> {
  const out: AskGradeResult[] = [];
  for (const ask of loadAsks(asks)) {
    const restricted = ask.held_out === true || ask.builder_readable !== true;
    const res = await execTool(client, ask.expected_first_tool, ask); let elapsedMs = res.elapsedMs;
    const outcomes = scoreChecks(ask.checks, res.reply, await fetchCitedTexts(client, ask.checks, res.reply, ask.turn_context ?? 'owner', ask.id));
    let passed = outcomes.every((o) => o.passed); let followupPassed: boolean | undefined;
    if (ask.follow_up) {
      const f = ask.follow_up; const fRes = await execTool(client, f.expected_first_tool, { id: `${ask.id}:followup`, question: f.question, turn_context: ask.turn_context, filter: f.filter, conversation_id: f.conversation_id, deep_read: f.deep_read, item_ids: f.pass_prior_ids ? res.reply.ids : f.item_ids });
      elapsedMs += fRes.elapsedMs; followupPassed = scoreChecks(f.checks, fRes.reply, await fetchCitedTexts(client, f.checks, fRes.reply, ask.turn_context ?? 'owner', `${ask.id}:followup`)).every((o) => o.passed); passed = passed && followupPassed;
    }
    const filters_passed: Record<string, boolean> = Object.fromEntries(Object.keys(ask.filter ?? {}).sort().map((k) => [k, true]));
    const toolUsed = res.reply.first_tool; const words = ask.question.trim() ? ask.question.trim().split(/\s+/).length : 0;
    const base: AskGradeResult = { id: ask.id, status: ask.status ?? 'kept', held_out: restricted, passed, question_word_count: words, language: ask.language, expected_first_tool: ask.expected_first_tool, tool_used: toolUsed, tool_matched: toolUsed !== null && toolUsed === ask.expected_first_tool, filters_passed, target_item_kind: res.meta.target_meta?.kind ?? res.firstKind, target_item_length: res.meta.target_meta?.length ?? res.firstLen, target_item_state: res.meta.target_meta?.state ?? null, ranks: res.meta.ranks ?? null, elapsed_ms: round(elapsedMs, 2) };
    out.push(restricted ? base : { ...base, checks: outcomes, ...(res.pages > 1 ? { pages: res.pages } : {}), ...(followupPassed !== undefined ? { followup_passed: followupPassed } : {}) });
  }
  return out;
}
