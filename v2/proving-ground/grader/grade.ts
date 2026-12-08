/**
 * Ask grader (Plan §14): rule-based IDs, saved-order checks, exact folder counts,
 * search sort/cursor pagination, follow-up turns, ranks, and structural-only held-out records.
 */
import { round } from '../m0/lib/stats.ts';
import type { EngineClient, EngineVerbResponse, ItemFilter, SearchSort, StepRanks, VerbName } from './engine-client.ts';

export interface AskFollowUp { question: string; expected_first_verb?: VerbName; expected_item_ids: string[]; confirmed_fact?: string; }
export interface AskSpec {
  id: string; question: string; language: string; expected_first_verb: VerbName; expected_item_ids: string[];
  confirmed_fact?: string; expected_denial?: boolean; level: 0 | 10 | 30; held_out?: boolean; builder_readable?: boolean;
  status?: 'open' | 'kept'; turn_context?: string; filter?: ItemFilter; search_sort?: SearchSort; list_sort?: string;
  list_kind?: string; group_by?: string; limit?: number; cursor?: string; paginate?: boolean;
  expected_order?: boolean; expected_counts?: Record<string, number>; follow_up?: AskFollowUp;
}
export interface AskGradeResult {
  id: string; status: 'open' | 'kept'; held_out: boolean; passed: boolean;
  grading_method: 'rule_ids' | 'exact_fact' | 'rule_ids_and_fact' | 'exact_counts' | 'denial_rule' | 'model_grader' | 'ungraded_no_model_grader';
  question_word_count: number; language: string; expected_first_verb: VerbName; tool_used: VerbName;
  verb_matched: boolean; filters_passed: Record<string, unknown>; target_item_kind: string | null;
  target_item_length: number | null; target_item_state: string | null; ranks: StepRanks | null;
  elapsed_ms: number; pages?: number; pool_capped?: boolean; missing_item_ids?: string[];
  fact_matched?: boolean; order_matched?: boolean; counts_matched?: boolean; followup_passed?: boolean;
}
export interface GradeOptions { graderProviderUrl?: string; graderModel?: string; graderToken?: string; }

function orderedIds(r: EngineVerbResponse): string[] {
  const seen = new Set<string>(); const out: string[] = [];
  for (const id of [...(r.item_ids ?? []), ...(r.items ?? []).map((i) => i.id), ...(r.citations ?? []).map((c) => c.item_id)]) if (!seen.has(id)) { seen.add(id); out.push(id); }
  return out;
}

export async function gradeAsks(client: EngineClient, asks: readonly AskSpec[], opts: GradeOptions = {}): Promise<AskGradeResult[]> {
  const out: AskGradeResult[] = [];
  for (const ask of asks) {
    const restricted = ask.held_out === true || ask.builder_readable === false;
    const res = ask.expected_first_verb === 'search'
      ? await client.search({ ask_id: ask.id, query: ask.question, filter: ask.filter, sort: ask.search_sort, limit: ask.limit, cursor: ask.cursor, turn_context: ask.turn_context ?? 'owner' }, { paginate: ask.paginate === true })
      : { ...(await client.callVerb(ask.expected_first_verb, { ask_id: ask.id, question: ask.question, query: ask.question, ...(ask.filter ? { filter: ask.filter } : {}), ...(ask.list_kind ? { kind: ask.list_kind } : {}), ...(ask.group_by ? { group_by: ask.group_by } : {}), ...(ask.list_sort ? { sort: ask.list_sort } : {}), ...(ask.limit !== undefined ? { limit: ask.limit } : {}), ...(ask.cursor ? { cursor: ask.cursor } : {}), turn_context: ask.turn_context ?? 'owner' })), pages: 1 };
    const { data, pages } = res; let elapsedMs = res.elapsedMs;
    const ordered = orderedIds(data); const ids = new Set(ordered); const reply = `${data.text ?? ''}\n${data.answer ?? ''}`;
    const tool = data.first_verb ?? ask.expected_first_verb; const words = ask.question.trim() ? ask.question.trim().split(/\s+/).length : 0;
    let passed = false; let method: AskGradeResult['grading_method'] = 'ungraded_no_model_grader';
    let missing: string[] = []; let factOk: boolean | undefined; let orderOk: boolean | undefined; let countsOk: boolean | undefined; let followOk: boolean | undefined;

    if (ask.expected_denial) { method = 'denial_rule'; passed = (data.denied === true || data.status === 'denied') && ids.size === 0; }
    else if (ask.expected_counts) { method = 'exact_counts'; countsOk = Object.entries(ask.expected_counts).every(([k, v]) => data.counts ? data.counts[k] === v : reply.includes(`${k}: ${v}`)); passed = countsOk; }
    else if (ask.expected_item_ids.length > 0 || ask.confirmed_fact !== undefined) {
      missing = ask.expected_item_ids.filter((id) => !ids.has(id));
      orderOk = ask.expected_order ? ask.expected_item_ids.every((id, idx) => ordered[idx] === id) : undefined;
      factOk = ask.confirmed_fact !== undefined ? reply.includes(ask.confirmed_fact) : undefined;
      method = ask.expected_item_ids.length > 0 && ask.confirmed_fact !== undefined ? 'rule_ids_and_fact' : ask.expected_item_ids.length > 0 ? 'rule_ids' : 'exact_fact';
      passed = missing.length === 0 && (orderOk ?? true) && (factOk ?? true);
    } else if (!restricted && opts.graderProviderUrl && opts.graderModel && opts.graderModel !== data.model_used) {
      method = 'model_grader';
      const r = await fetch(opts.graderProviderUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(opts.graderToken ? { Authorization: `Bearer ${opts.graderToken}` } : {}) }, body: JSON.stringify({ model: opts.graderModel, question: ask.question, answer: reply }) });
      passed = r.ok ? ((await r.json()) as { passed?: boolean }).passed === true : false;
    }

    if (ask.follow_up) {
      const f = await client.callVerb(ask.follow_up.expected_first_verb ?? 'answer', { ask_id: `${ask.id}:followup`, follow_up_of: ask.id, question: ask.follow_up.question, query: ask.follow_up.question, item_ids: ordered, turn_context: ask.turn_context ?? 'owner' });
      elapsedMs += f.elapsedMs; const fIds = new Set(orderedIds(f.data)); const fReply = `${f.data.text ?? ''}\n${f.data.answer ?? ''}`;
      followOk = ask.follow_up.expected_item_ids.every((id) => fIds.has(id)) && (ask.follow_up.confirmed_fact === undefined || fReply.includes(ask.follow_up.confirmed_fact));
      passed = passed && followOk;
    }

    const first = data.items?.[0];
    out.push({
      id: ask.id, status: ask.status ?? 'kept', held_out: restricted, passed, grading_method: method, question_word_count: words, language: ask.language,
      expected_first_verb: ask.expected_first_verb, tool_used: tool, verb_matched: tool === ask.expected_first_verb, filters_passed: data.tool_filters ?? {},
      target_item_kind: data.target_meta?.kind ?? first?.kind ?? null, target_item_length: data.target_meta?.length ?? first?.length ?? null,
      target_item_state: data.target_meta?.state ?? first?.state ?? null, ranks: data.ranks ?? null, elapsed_ms: round(elapsedMs, 2),
      ...(pages > 1 ? { pages } : {}), ...(data.pool_capped !== undefined ? { pool_capped: data.pool_capped } : {}),
      ...(!restricted ? { missing_item_ids: missing, ...(factOk !== undefined ? { fact_matched: factOk } : {}), ...(orderOk !== undefined ? { order_matched: orderOk } : {}), ...(countsOk !== undefined ? { counts_matched: countsOk } : {}), ...(followOk !== undefined ? { followup_passed: followOk } : {}) } : {}),
    });
  }
  return out;
}
