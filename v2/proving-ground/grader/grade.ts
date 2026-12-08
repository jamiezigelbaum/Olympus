/**
 * Ask grader (Plan §14): rule-based IDs, exact confirmed facts, per-step ranks,
 * first-verb selection, optional different-model grader ONLY for open-ended
 * builder-readable asks, and structural-only diagnostics for held-out asks.
 */
import { round } from '../m0/lib/stats.ts';
import type { EngineClient, EngineVerbResponse, StepRanks, VerbName } from './engine-client.ts';

export interface AskSpec {
  id: string; question: string; language: string; expected_first_verb: VerbName; expected_item_ids: string[];
  confirmed_fact?: string; expected_denial?: boolean; level: 0 | 10 | 30; held_out?: boolean;
  builder_readable?: boolean; status?: 'open' | 'kept'; turn_context?: string;
}
export interface AskGradeResult {
  id: string; status: 'open' | 'kept'; held_out: boolean; passed: boolean;
  grading_method: 'rule_ids' | 'exact_fact' | 'rule_ids_and_fact' | 'denial_rule' | 'model_grader' | 'ungraded_no_model_grader';
  question_word_count: number; language: string; expected_first_verb: VerbName; tool_used: VerbName;
  verb_matched: boolean; filters_passed: Record<string, unknown>; target_item_kind: string | null;
  target_item_length: number | null; target_item_state: string | null; ranks: StepRanks | null;
  elapsed_ms: number; missing_item_ids?: string[]; fact_matched?: boolean;
}
export interface GradeOptions { graderProviderUrl?: string; graderModel?: string; graderToken?: string; }

const returnedIds = (r: EngineVerbResponse): Set<string> => new Set([...(r.item_ids ?? []), ...(r.items ?? []).map((i) => i.id), ...(r.citations ?? []).map((c) => c.item_id)]);

export async function gradeAsks(client: EngineClient, asks: readonly AskSpec[], opts: GradeOptions = {}): Promise<AskGradeResult[]> {
  const out: AskGradeResult[] = [];
  for (const ask of asks) {
    const restricted = ask.held_out === true || ask.builder_readable === false;
    const { data, elapsedMs } = await client.callVerb(ask.expected_first_verb, { ask_id: ask.id, question: ask.question, query: ask.question, turn_context: ask.turn_context ?? 'owner' });
    const ids = returnedIds(data); const reply = `${data.text ?? ''}\n${data.answer ?? ''}`;
    const tool = data.first_verb ?? ask.expected_first_verb;
    const words = ask.question.trim() ? ask.question.trim().split(/\s+/).length : 0;
    let passed = false; let method: AskGradeResult['grading_method'] = 'ungraded_no_model_grader';
    let missing: string[] = []; let factOk: boolean | undefined;

    if (ask.expected_denial) { method = 'denial_rule'; passed = (data.denied === true || data.status === 'denied') && ids.size === 0; }
    else if (ask.expected_item_ids.length > 0 || ask.confirmed_fact !== undefined) {
      missing = ask.expected_item_ids.filter((id) => !ids.has(id));
      factOk = ask.confirmed_fact !== undefined ? reply.includes(ask.confirmed_fact) : undefined;
      method = ask.expected_item_ids.length > 0 && ask.confirmed_fact !== undefined ? 'rule_ids_and_fact' : ask.expected_item_ids.length > 0 ? 'rule_ids' : 'exact_fact';
      passed = missing.length === 0 && (factOk ?? true);
    } else if (!restricted && opts.graderProviderUrl && opts.graderModel && opts.graderModel !== data.model_used) {
      method = 'model_grader';
      const r = await fetch(opts.graderProviderUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(opts.graderToken ? { Authorization: `Bearer ${opts.graderToken}` } : {}) }, body: JSON.stringify({ model: opts.graderModel, question: ask.question, answer: reply }) });
      passed = r.ok ? ((await r.json()) as { passed?: boolean }).passed === true : false;
    }

    const first = data.items?.[0];
    out.push({
      id: ask.id, status: ask.status ?? 'kept', held_out: restricted, passed, grading_method: method,
      question_word_count: words, language: ask.language, expected_first_verb: ask.expected_first_verb,
      tool_used: tool, verb_matched: tool === ask.expected_first_verb, filters_passed: data.tool_filters ?? {},
      target_item_kind: data.target_meta?.kind ?? first?.kind ?? null, target_item_length: data.target_meta?.length ?? first?.length ?? null,
      target_item_state: data.target_meta?.state ?? first?.state ?? null, ranks: data.ranks ?? null, elapsed_ms: round(elapsedMs, 2),
      ...(!restricted ? { missing_item_ids: missing, ...(factOk !== undefined ? { fact_matched: factOk } : {}) } : {}),
    });
  }
  return out;
}
