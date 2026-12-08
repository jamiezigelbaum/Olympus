/**
 * Ask grader (Plan §14): rule-based IDs, exact-once & order, sender/from_me,
 * half-name chat lookup, exact fact boundary matching, exact counts, cursor
 * pagination, follow-up turns, and structural-only held-out records.
 */
import type { FormattedMessage, ListGroupBy, ListKind, ListSort, SearchSort } from '../../packages/memory-core/src/types.ts';
import type { ExpectedMessageSender } from '../archive/world.ts';
import { round } from '../m0/lib/stats.ts';
import { buildCaller, type EngineClient, type GraderItemFilter, type GraderMeta, type ReadOrder, type StepRanks, type VerbName } from './engine-client.ts';

const LEVEL_SECRET = 30; // number-ok: v2 Secret privacy level enum
export interface AskFollowUp { question: string; expected_first_verb?: VerbName; expected_item_ids: string[]; confirmed_fact?: string; }
export interface AskSpec {
  id: string; question: string; language: string; expected_first_verb: VerbName; expected_item_ids: string[];
  expected_conversation_ids?: string[]; expected_senders?: ExpectedMessageSender[]; confirmed_fact?: string;
  expected_denial?: boolean; level: 0 | 10 | 30; held_out?: boolean; builder_readable?: boolean; status?: 'open' | 'kept'; // number-ok: v2 privacy levels
  turn_context?: string; filter?: GraderItemFilter; search_sort?: SearchSort; list_sort?: ListSort; read_order?: ReadOrder;
  list_kind?: ListKind; group_by?: ListGroupBy; limit?: number; cursor?: string; paginate?: boolean;
  expected_order?: boolean; expected_exact_messages?: boolean; expected_counts?: Record<string, number>; follow_up?: AskFollowUp;
}
export interface AskGradeResult {
  id: string; status: 'open' | 'kept'; held_out: boolean; passed: boolean;
  grading_method: 'rule_ids' | 'exact_fact' | 'rule_ids_and_fact' | 'exact_counts' | 'conversation_lookup' | 'denial_rule' | 'model_grader' | 'ungraded_no_model_grader';
  question_word_count: number; language: string; expected_first_verb: VerbName; tool_used: VerbName | null; verb_matched: boolean;
  filters_passed: Record<string, unknown>; target_item_kind: string | null; target_item_length: number | null; target_item_state: string | null;
  ranks: StepRanks | null; elapsed_ms: number; pages?: number; pool_capped?: boolean; missing_item_ids?: string[];
  fact_matched?: boolean; order_matched?: boolean; senders_matched?: boolean; counts_matched?: boolean; followup_passed?: boolean;
}
export interface GradeOptions { graderProviderUrl?: string; graderModel?: string; graderToken?: string; }
interface Norm { rawIds: string[]; convIds: string[]; messages: readonly FormattedMessage[]; reply: string; counts: Record<string, number>; denied: boolean; modelUsed?: string; poolCapped?: boolean; meta: GraderMeta; firstKind: string | null; firstLen: number | null; pages: number; elapsedMs: number; }
const deniedNorm = (meta: GraderMeta, elapsedMs: number, pages = 1): Norm => ({ rawIds: [], convIds: [], messages: [], reply: '', counts: {}, denied: true, meta, firstKind: null, firstLen: null, pages, elapsedMs });

export function matchesExactFact(reply: string, fact: string): boolean {
  if (!fact) return false; const esc = fact.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const lead = /^[\p{L}\p{N}_]/u.test(fact) ? '(?<![\\p{L}\\p{N}_])' : ''; const trail = /^https?:\/\//i.test(fact) ? '(?![A-Za-z0-9_/?#&=%-])' : /[\p{L}\p{N}_]$/u.test(fact) ? '(?![\\p{L}\\p{N}_])' : '';
  const num = /^\d+(?:\.\d+)?$/.test(fact); return new RegExp(`${lead}${num ? '(?<!\\d\\.)' : ''}${esc}${num ? '(?!\\.\\d)' : ''}${trail}`, 'u').test(reply);
}
async function execAskVerb(client: EngineClient, verb: VerbName, ask: Pick<AskSpec, 'id' | 'question' | 'filter' | 'search_sort' | 'list_sort' | 'read_order' | 'list_kind' | 'group_by' | 'limit' | 'cursor' | 'paginate' | 'expected_item_ids' | 'turn_context'>, itemIdsOverride?: string[]): Promise<Norm> {
  const caller = buildCaller(ask.turn_context ?? 'owner', ask.id);
  if (verb === 'search') {
    const r = await client.search({ query: ask.question, ...(ask.filter ? { filter: ask.filter } : {}), ...(ask.search_sort ? { sort: ask.search_sort } : {}), ...(ask.limit !== undefined ? { limit: ask.limit } : {}), ...(ask.cursor ? { cursor: ask.cursor } : {}) }, caller, { paginate: ask.paginate === true });
    if (r.data.status === 'denied') return deniedNorm(r.data, r.elapsedMs, r.pages);
    const h0 = r.data.hits[0]; return { rawIds: r.data.hits.map((h) => h.item_id), convIds: [], messages: [], reply: r.data.hits.map((h) => h.snippet ?? h.title ?? '').join('\n'), counts: {}, denied: false, poolCapped: r.data.pool_capped, meta: r.data, firstKind: h0?.media_kind ?? null, firstLen: h0?.snippet?.length ?? null, pages: r.pages, elapsedMs: r.elapsedMs };
  }
  if (verb === 'read') {
    const r = await client.read({ ...(itemIdsOverride ? { item_ids: itemIdsOverride } : ask.filter ? { filter: ask.filter } : ask.expected_item_ids.length ? { item_ids: ask.expected_item_ids } : {}), ...(ask.read_order ? { order: ask.read_order } : {}), ...(ask.cursor ? { cursor: ask.cursor } : {}) }, caller, { paginate: ask.paginate === true });
    if (r.data.status === 'denied') return deniedNorm(r.data, r.elapsedMs, r.pages);
    const msgs = r.data.messages ?? []; const its = r.data.items; return { rawIds: msgs.length ? msgs.map((m) => m.item_id) : its.map((i) => i.item_id), convIds: [], messages: msgs, reply: (msgs.length ? msgs.map((m) => m.text ?? m.formatted_line ?? '') : its.map((i) => i.text ?? '')).join('\n'), counts: {}, denied: Boolean(r.data.denied_reason || r.data.approval_required), meta: r.data, firstKind: its[0]?.media_kind ?? (msgs.length ? 'text' : null), firstLen: its[0]?.total_chars ?? msgs[0]?.text?.length ?? null, pages: r.pages, elapsedMs: r.elapsedMs };
  }
  if (verb === 'list') {
    const r = await client.list({ ...(ask.filter ?? {}), ...(ask.list_kind ? { kind: ask.list_kind } : {}), ...(ask.group_by ? { group_by: ask.group_by } : {}), ...(ask.list_sort ? { sort: ask.list_sort } : {}), ...(ask.limit !== undefined ? { limit: ask.limit } : {}), ...(ask.cursor ? { cursor: ask.cursor } : {}) }, caller);
    if (r.data.status === 'denied') return deniedNorm(r.data, r.elapsedMs);
    const counts: Record<string, number> = {}; for (const c of r.data.counts ?? []) { counts[c.label] = c.count; counts[c.key] = c.count; }
    if (r.data.exact_count !== undefined) counts.total = r.data.exact_count; else if (typeof r.data.total_matching === 'number') counts.total = r.data.total_matching;
    const its = r.data.items ?? []; const convs = r.data.conversations ?? []; return { rawIds: its.map((i) => i.item_id), convIds: convs.map((c) => c.conversation_id), messages: [], reply: [...convs.map((c) => c.title), ...its.map((i) => i.preview ?? i.title ?? ''), ...(r.data.exact_count !== undefined ? [String(r.data.exact_count)] : [])].join('\n'), counts, denied: false, meta: r.data, firstKind: its[0]?.media_kind ?? null, firstLen: its[0]?.preview?.length ?? null, pages: 1, elapsedMs: r.elapsedMs };
  }
  if (verb === 'answer') {
    const r = await client.answer({ question: ask.question, ...(itemIdsOverride ? { item_ids: itemIdsOverride } : {}), ...(ask.filter ? { filter: ask.filter } : {}) }, caller);
    return r.data.status === 'denied' ? deniedNorm(r.data, r.elapsedMs) : { rawIds: r.data.citations.map((c) => c.item_id), convIds: [], messages: [], reply: r.data.answer, counts: {}, denied: Boolean(r.data.approval_required), modelUsed: r.data.model_used, meta: r.data, firstKind: null, firstLen: r.data.answer.length, pages: 1, elapsedMs: r.elapsedMs };
  }
  const r = await client.manage({ action: 'privacy', op: 'set_item_level', ...(ask.expected_item_ids[0] ? { item_id: ask.expected_item_ids[0] } : {}), level: 0 }, caller);
  return r.data.status === 'denied' ? deniedNorm(r.data, r.elapsedMs) : { rawIds: [], convIds: [], messages: [], reply: r.data.summary, counts: {}, denied: Boolean('approval_required' in r.data && r.data.approval_required), meta: r.data, firstKind: null, firstLen: null, pages: 1, elapsedMs: r.elapsedMs };
}

export async function gradeAsks(client: EngineClient, asks: readonly AskSpec[], opts: GradeOptions = {}): Promise<AskGradeResult[]> {
  const out: AskGradeResult[] = [];
  for (const ask of asks) {
    const restricted = ask.held_out === true || ask.builder_readable !== true;
    const res = await execAskVerb(client, ask.expected_first_verb, ask); let elapsedMs = res.elapsedMs;
    const idSet = new Set(res.rawIds); const hasDup = res.rawIds.length !== idSet.size;
    const tool: VerbName | null = res.meta.first_verb ?? null;
    const words = ask.question.trim() ? ask.question.trim().split(/\s+/).length : 0;
    let passed = false; let method: AskGradeResult['grading_method'] = 'ungraded_no_model_grader';
    let missing: string[] = []; let factOk: boolean | undefined; let orderOk: boolean | undefined; let sendersOk: boolean | undefined; let countsOk: boolean | undefined; let followOk: boolean | undefined;

    if (ask.expected_denial) { method = 'denial_rule'; passed = res.denied && res.rawIds.length === 0; }
    else if (ask.expected_counts) { method = 'exact_counts'; countsOk = Object.entries(ask.expected_counts).every(([k, v]) => res.counts[k] === v); passed = countsOk; }
    else if (ask.expected_conversation_ids?.length) {
      method = 'conversation_lookup'; factOk = ask.confirmed_fact !== undefined ? matchesExactFact(res.reply, ask.confirmed_fact) : undefined;
      passed = ask.expected_conversation_ids.every((id) => res.convIds.includes(id)) && (factOk ?? true);
    } else if (ask.expected_item_ids.length > 0 || ask.confirmed_fact !== undefined) {
      missing = ask.expected_item_ids.filter((id) => !idSet.has(id));
      orderOk = ask.expected_exact_messages ? !hasDup && res.rawIds.length === ask.expected_item_ids.length && ask.expected_item_ids.every((id, i) => res.rawIds[i] === id) : ask.expected_order ? !hasDup && ask.expected_item_ids.every((id, i) => res.rawIds[i] === id) : undefined;
      sendersOk = ask.expected_senders?.length ? res.messages.length === ask.expected_senders.length && ask.expected_senders.every((s, i) => res.messages[i]?.item_id === s.item_id && res.messages[i]?.sender.display_name === s.display_name && res.messages[i]?.sender.is_from_me === s.is_from_me) : undefined;
      factOk = ask.confirmed_fact !== undefined ? matchesExactFact(res.reply, ask.confirmed_fact) : undefined;
      method = ask.expected_item_ids.length > 0 && ask.confirmed_fact !== undefined ? 'rule_ids_and_fact' : ask.expected_item_ids.length > 0 ? 'rule_ids' : 'exact_fact';
      passed = missing.length === 0 && (orderOk ?? true) && (sendersOk ?? true) && (factOk ?? true);
    } else if (!restricted && ask.level < LEVEL_SECRET && opts.graderProviderUrl && opts.graderModel && opts.graderModel !== res.modelUsed) {
      method = 'model_grader';
      const r = await fetch(opts.graderProviderUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(opts.graderToken ? { Authorization: `Bearer ${opts.graderToken}` } : {}) }, body: JSON.stringify({ model: opts.graderModel, question: ask.question, answer: res.reply }) });
      passed = r.ok ? ((await r.json()) as { passed?: boolean }).passed === true : false;
    }
    if (ask.follow_up) {
      const f = await execAskVerb(client, ask.follow_up.expected_first_verb ?? 'answer', { id: `${ask.id}:followup`, question: ask.follow_up.question, expected_item_ids: ask.follow_up.expected_item_ids, turn_context: ask.turn_context }, res.rawIds);
      elapsedMs += f.elapsedMs; const fSet = new Set(f.rawIds);
      followOk = ask.follow_up.expected_item_ids.every((id) => fSet.has(id)) && (ask.follow_up.confirmed_fact === undefined || matchesExactFact(f.reply, ask.follow_up.confirmed_fact));
      passed = passed && followOk;
    }
    out.push({
      id: ask.id, status: ask.status ?? 'kept', held_out: restricted, passed, grading_method: method, question_word_count: words, language: ask.language,
      expected_first_verb: ask.expected_first_verb, tool_used: tool, verb_matched: tool !== null && tool === ask.expected_first_verb,
      filters_passed: res.meta.tool_filters ?? {}, target_item_kind: res.meta.target_meta?.kind ?? res.firstKind, target_item_length: res.meta.target_meta?.length ?? res.firstLen, target_item_state: res.meta.target_meta?.state ?? null,
      ranks: res.meta.ranks ?? null, elapsed_ms: round(elapsedMs, 2), ...(res.pages > 1 ? { pages: res.pages } : {}), ...(res.poolCapped !== undefined ? { pool_capped: res.poolCapped } : {}),
      ...(!restricted ? { missing_item_ids: missing, ...(factOk !== undefined ? { fact_matched: factOk } : {}), ...(orderOk !== undefined ? { order_matched: orderOk } : {}), ...(sendersOk !== undefined ? { senders_matched: sendersOk } : {}), ...(countsOk !== undefined ? { counts_matched: countsOk } : {}), ...(followOk !== undefined ? { followup_passed: followOk } : {}) } : {}),
    });
  }
  return out;
}
