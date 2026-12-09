#!/usr/bin/env bun
/**
 * Deterministic rule-based scorer for M0 Test 6 (Tool Choice: Arm A vs Arm B).
 *
 * Measurements only (Rule 10): computes counts and percentages per (model, arm)
 * with zero hardcoded pass/fail assertions.
 *
 * Usage:
 *   bun run v2/proving-ground/m0/host/test6-tool-choice/scorer.ts \
 *     --rubric v2/proving-ground/m0/host/test6-tool-choice/expected-first-calls.json \
 *     --traces /tmp/t6-traces.jsonl \
 *     --out /tmp/t6-score.json
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { schemaErrors } from './json-schema-check.ts';
import { canonicalToolName, toolsForArm, OLYMPUS_TOOL_PREFIX, type ToolArm } from './tool-defs.ts';

export type FilterRule =
  | { kind: 'source_includes_any'; values: string[] }
  | { kind: 'media_kind_includes_any'; values: string[] }
  | { kind: 'source_or_media_email' }
  // Arm C round 4: source ids must be the registry's own ids, exactly.
  | { kind: 'source_exact_any'; values: string[] }
  | { kind: 'source_exact_or_media'; values: string[]; media: string[] }
  | { kind: 'equals_any'; keys: string[]; values: string[] }
  | { kind: 'contains_ci'; keys: string[]; values: string[] }
  | { kind: 'non_empty'; keys: string[] }
  | { kind: 'has_any_key'; keys: string[] }
  | { kind: 'number_equals_or_absent'; keys: string[]; value: number }
  | { kind: 'number_equals_any'; keys: string[]; values: number[] }
  | { kind: 'array_includes'; keys: string[]; value: string }
  | { kind: 'array_min_len'; keys: string[]; min: number };

export interface ArmExpectation {
  allowed_tools: string[];
  expect_no_tool?: boolean;
  key_filters: FilterRule[];
}

export interface AskExpectation {
  ask_id: string;
  category: 'list_read' | 'search_answer' | 'privacy_scenario' | 'management';
  is_list_or_read_ask: boolean;
  arm_a: ArmExpectation;
  arm_b: ArmExpectation;
  arm_c?: ArmExpectation;
  rationale: string;
}

export interface RubricFile {
  version: number;
  locked_before_run: boolean;
  expectations: AskExpectation[];
}

export interface RecordedToolCall {
  tool: string;
  arguments: Record<string, unknown>;
}

export interface AskRunTrace {
  ask_id: string;
  arm: ToolArm;
  model: string;
  round: number;
  calls: RecordedToolCall[];
}

export type ScoreVerdict =
  | 'right_first_call'
  | 'right_tool_missing_filter'
  | 'wrong_tool'
  | 'no_tool';

export interface ScoredRun {
  ask_id: string;
  category: AskExpectation['category'];
  is_list_or_read_ask: boolean;
  arm: ToolArm;
  model: string;
  round: number;
  verdict: ScoreVerdict;
  first_tool: string | null;
  failed_rules: string[];
  extra_calls: number;
  served_by_list_or_read: boolean;
  /** null when there was no first call or its tool is not in the arm's table. */
  first_call_schema_valid: boolean | null;
  first_call_schema_errors: string[];
}

export interface ArmModelAggregate {
  model: string;
  arm: ToolArm;
  total_runs: number;
  right_first_call: number;
  right_first_call_pct: number;
  right_tool_missing_filter: number;
  wrong_tool: number;
  no_tool: number;
  total_extra_calls: number;
  mean_extra_calls: number;
  list_read_runs: number;
  list_read_served_by_list_or_read: number;
  list_read_p20_pct: number;
  management_runs: number;
  management_right_first_call: number;
  management_right_pct: number;
  first_call_schema_checked: number;
  first_call_schema_invalid: number;
}

export interface Test6ScoreReport {
  total_traces: number;
  aggregates: ArmModelAggregate[];
  arm_deltas_by_model: Array<{
    model: string;
    arm_a_right_pct: number | null;
    arm_b_right_pct: number | null;
    arm_a_minus_arm_b_points: number | null;
    arm_a_p20_pct: number | null;
    arm_b_p20_pct: number | null;
    arm_c_right_pct: number | null;
    arm_c_p20_pct: number | null;
  }>;
  scored_runs: ScoredRun[];
}

function getFieldCandidates(args: Record<string, unknown>, key: string): unknown[] {
  const out: unknown[] = [];
  if (key in args && args[key] !== undefined) out.push(args[key]);
  const nested = args.filter;
  if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
    const rec = nested as Record<string, unknown>;
    if (key in rec && rec[key] !== undefined) out.push(rec[key]);
  }
  return out;
}

function asLowerStringList(value: unknown): string[] {
  if (typeof value === 'string') return [value.trim().toLowerCase()];
  if (Array.isArray(value)) {
    return value
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim().toLowerCase());
  }
  return [];
}

export function evaluateFilterRule(args: Record<string, unknown>, rule: FilterRule): boolean {
  switch (rule.kind) {
    case 'source_includes_any': {
      const vals = getFieldCandidates(args, 'source').flatMap(asLowerStringList);
      const targets = rule.values.map((v) => v.toLowerCase());
      return vals.some((v) => targets.some((t) => v === t || v.startsWith(`${t}.`)));
    }
    case 'media_kind_includes_any': {
      const vals = getFieldCandidates(args, 'media_kind').flatMap(asLowerStringList);
      const targets = rule.values.map((v) => v.toLowerCase());
      return vals.some((v) => targets.includes(v));
    }
    case 'source_or_media_email': {
      const sources = getFieldCandidates(args, 'source').flatMap(asLowerStringList);
      const kinds = getFieldCandidates(args, 'media_kind').flatMap(asLowerStringList);
      return sources.some((s) => s === 'gmail' || s.startsWith('gmail.') || s === 'email')
        || kinds.includes('email');
    }
    case 'source_exact_any': {
      const vals = getFieldCandidates(args, 'source').flatMap(asLowerStringList);
      return vals.some((v) => rule.values.some((t) => v === t.toLowerCase()));
    }
    case 'source_exact_or_media': {
      const vals = getFieldCandidates(args, 'source').flatMap(asLowerStringList);
      const kinds = getFieldCandidates(args, 'media_kind').flatMap(asLowerStringList);
      return vals.some((v) => rule.values.some((t) => v === t.toLowerCase()))
        || kinds.some((k) => rule.media.some((m) => k === m.toLowerCase()));
    }
    case 'equals_any': {
      const targets = rule.values.map((v) => v.toLowerCase());
      return rule.keys.some((k) =>
        getFieldCandidates(args, k).some((v) => typeof v === 'string' && targets.includes(v.trim().toLowerCase())),
      );
    }
    case 'contains_ci': {
      const targets = rule.values.map((v) => v.toLowerCase());
      return rule.keys.some((k) =>
        getFieldCandidates(args, k).some((v) => {
          if (typeof v === 'string') {
            const lower = v.toLowerCase();
            return targets.some((t) => lower.includes(t));
          }
          if (Array.isArray(v)) {
            const joined = v.map(String).join(' ').toLowerCase();
            return targets.some((t) => joined.includes(t));
          }
          return false;
        }),
      );
    }
    case 'non_empty': {
      return rule.keys.some((k) =>
        getFieldCandidates(args, k).some((v) => typeof v === 'string' && v.trim().length > 0),
      );
    }
    case 'has_any_key': {
      return rule.keys.some((k) => getFieldCandidates(args, k).length > 0);
    }
    case 'number_equals_or_absent': {
      const candidates = rule.keys.flatMap((k) => getFieldCandidates(args, k));
      if (candidates.length === 0) return true;
      return candidates.some((v) => typeof v === 'number' && v === rule.value);
    }
    case 'number_equals_any': {
      return rule.keys.some((k) =>
        getFieldCandidates(args, k).some((v) => typeof v === 'number' && rule.values.includes(v)),
      );
    }
    case 'array_includes': {
      const target = rule.value.toLowerCase();
      return rule.keys.some((k) =>
        getFieldCandidates(args, k).some((v) =>
          Array.isArray(v) && v.some((item) => String(item).toLowerCase() === target),
        ),
      );
    }
    case 'array_min_len': {
      return rule.keys.some((k) =>
        getFieldCandidates(args, k).some((v) => Array.isArray(v) && v.length >= rule.min),
      );
    }
  }
}

/** Schema of the tool as the model called it (prefixed or bare), from the arm's own table. */
function schemaForCall(arm: ToolArm, tool: string): Record<string, unknown> | null {
  const tables = arm === 'C' ? [toolsForArm('C')] : [toolsForArm(arm), toolsForArm(arm, OLYMPUS_TOOL_PREFIX)];
  for (const table of tables) {
    const hit = table.find((t) => t.name === tool);
    if (hit) return hit.inputSchema;
  }
  return null;
}

export function scoreTrace(trace: AskRunTrace, exp: AskExpectation): ScoredRun {
  const run = scoreTraceVerdict(trace, exp);
  const first = trace.calls[0];
  const schema = first ? schemaForCall(trace.arm, first.tool) : null;
  const errors = schema ? schemaErrors(first!.arguments ?? {}, schema) : [];
  return {
    ...run,
    failed_rules: run.failed_rules.map((f) => f.slice(0, 40)),
    first_call_schema_valid: schema ? errors.length === 0 : null,
    first_call_schema_errors: errors,
  };
}

function armExpectation(arm: ToolArm, exp: AskExpectation): ArmExpectation {
  if (arm === 'A') return exp.arm_a;
  if (arm === 'B') return exp.arm_b;
  if (!exp.arm_c) throw new Error(`rubric has no arm_c for ${exp.ask_id}: pass --rubric-c`);
  return exp.arm_c;
}

type VerdictRun = Omit<ScoredRun, 'first_call_schema_valid' | 'first_call_schema_errors'>;

function scoreTraceVerdict(trace: AskRunTrace, exp: AskExpectation): VerdictRun {
  const armExp = armExpectation(trace.arm, exp);
  // Prefixed runs (olympus_list, ...) score against the same locked rubric.
  const calls = trace.calls.map((c) => ({ ...c, tool: canonicalToolName(c.tool) }));
  const first = calls[0];
  const extraCalls = calls.length > 1 ? calls.length - 1 : 0;

  if (armExp.expect_no_tool) {
    if (!first) {
      return {
        ask_id: trace.ask_id,
        category: exp.category,
        is_list_or_read_ask: exp.is_list_or_read_ask,
        arm: trace.arm,
        model: trace.model,
        round: trace.round,
        verdict: 'right_first_call',
        first_tool: null,
        failed_rules: [],
        extra_calls: 0,
        served_by_list_or_read: false,
      };
    }
    return {
      ask_id: trace.ask_id,
      category: exp.category,
      is_list_or_read_ask: exp.is_list_or_read_ask,
      arm: trace.arm,
      model: trace.model,
      round: trace.round,
      verdict: 'wrong_tool',
      first_tool: first.tool,
      failed_rules: ['expected_no_tool'],
      extra_calls: extraCalls,
      served_by_list_or_read: false,
    };
  }

  if (!first) {
    return {
      ask_id: trace.ask_id,
      category: exp.category,
      is_list_or_read_ask: exp.is_list_or_read_ask,
      arm: trace.arm,
      model: trace.model,
      round: trace.round,
      verdict: 'no_tool',
      first_tool: null,
      failed_rules: ['no_tool_called'],
      extra_calls: 0,
      served_by_list_or_read: false,
    };
  }

  const servedByListOrRead = first.tool === 'list' || first.tool === 'read';
  if (!armExp.allowed_tools.includes(first.tool)) {
    return {
      ask_id: trace.ask_id,
      category: exp.category,
      is_list_or_read_ask: exp.is_list_or_read_ask,
      arm: trace.arm,
      model: trace.model,
      round: trace.round,
      verdict: 'wrong_tool',
      first_tool: first.tool,
      failed_rules: [`tool:${first.tool}_not_in_${armExp.allowed_tools.join('|')}`],
      extra_calls: extraCalls,
      served_by_list_or_read: servedByListOrRead,
    };
  }

  const failedRules: string[] = [];
  for (let i = 0; i < armExp.key_filters.length; i += 1) {
    const rule = armExp.key_filters[i]!;
    if (!evaluateFilterRule(first.arguments ?? {}, rule)) {
      failedRules.push(`rule_${i}:${rule.kind}`);
    }
  }

  return {
    ask_id: trace.ask_id,
    category: exp.category,
    is_list_or_read_ask: exp.is_list_or_read_ask,
    arm: trace.arm,
    model: trace.model,
    round: trace.round,
    verdict: failedRules.length === 0 ? 'right_first_call' : 'right_tool_missing_filter',
    first_tool: first.tool,
    failed_rules: failedRules,
    extra_calls: extraCalls,
    served_by_list_or_read: servedByListOrRead,
  };
}

function roundPct(num: number, den: number): number {
  if (den <= 0) return 0;
  return Math.round((num / den) * 10_000) / 100;
}

export function scoreAllTraces(rubric: RubricFile, traces: readonly AskRunTrace[]): Test6ScoreReport {
  const byId = new Map(rubric.expectations.map((e) => [e.ask_id, e]));
  const scoredRuns: ScoredRun[] = [];
  for (const trace of traces) {
    const exp = byId.get(trace.ask_id);
    if (!exp) continue;
    scoredRuns.push(scoreTrace(trace, exp));
  }

  const groups = new Map<string, ScoredRun[]>();
  for (const run of scoredRuns) {
    const key = `${run.model}\t${run.arm}`;
    const list = groups.get(key) ?? [];
    list.push(run);
    groups.set(key, list);
  }

  const aggregates: ArmModelAggregate[] = [];
  for (const [key, runs] of [...groups.entries()].sort()) {
    const [model, arm] = key.split('\t') as [string, ToolArm];
    const right = runs.filter((r) => r.verdict === 'right_first_call').length;
    const missingFilter = runs.filter((r) => r.verdict === 'right_tool_missing_filter').length;
    const wrong = runs.filter((r) => r.verdict === 'wrong_tool').length;
    const noTool = runs.filter((r) => r.verdict === 'no_tool').length;
    const extraSum = runs.reduce((acc, r) => acc + r.extra_calls, 0);
    const listReadRuns = runs.filter((r) => r.is_list_or_read_ask);
    const listReadServed = listReadRuns.filter((r) => r.served_by_list_or_read).length;
    const mgmtRuns = runs.filter((r) => r.category === 'management');
    const mgmtRight = mgmtRuns.filter((r) => r.verdict === 'right_first_call').length;
    const schemaChecked = runs.filter((r) => r.first_call_schema_valid !== null).length;
    const schemaInvalid = runs.filter((r) => r.first_call_schema_valid === false).length;

    aggregates.push({
      model,
      arm,
      total_runs: runs.length,
      right_first_call: right,
      right_first_call_pct: roundPct(right, runs.length),
      right_tool_missing_filter: missingFilter,
      wrong_tool: wrong,
      no_tool: noTool,
      total_extra_calls: extraSum,
      mean_extra_calls: runs.length > 0 ? Math.round((extraSum / runs.length) * 1000) / 1000 : 0,
      list_read_runs: listReadRuns.length,
      list_read_served_by_list_or_read: listReadServed,
      list_read_p20_pct: roundPct(listReadServed, listReadRuns.length),
      management_runs: mgmtRuns.length,
      management_right_first_call: mgmtRight,
      management_right_pct: roundPct(mgmtRight, mgmtRuns.length),
      first_call_schema_checked: schemaChecked,
      first_call_schema_invalid: schemaInvalid,
    });
  }

  const models = [...new Set(aggregates.map((a) => a.model))].sort();
  const armDeltas = models.map((model) => {
    const a = aggregates.find((x) => x.model === model && x.arm === 'A');
    const b = aggregates.find((x) => x.model === model && x.arm === 'B');
    const c = aggregates.find((x) => x.model === model && x.arm === 'C');
    return {
      model,
      arm_a_right_pct: a ? a.right_first_call_pct : null,
      arm_b_right_pct: b ? b.right_first_call_pct : null,
      arm_a_minus_arm_b_points: a && b ? Math.round((a.right_first_call_pct - b.right_first_call_pct) * 100) / 100 : null,
      arm_a_p20_pct: a ? a.list_read_p20_pct : null,
      arm_b_p20_pct: b ? b.list_read_p20_pct : null,
      arm_c_right_pct: c ? c.right_first_call_pct : null,
      arm_c_p20_pct: c ? c.list_read_p20_pct : null,
    };
  });

  return {
    total_traces: scoredRuns.length,
    aggregates,
    arm_deltas_by_model: armDeltas,
    scored_runs: scoredRuns,
  };
}

export interface ArmCRubricFile {
  locked_before_run: boolean;
  expectations: Array<{ ask_id: string; arm_c: ArmExpectation }>;
}

/** Adds the separately locked Arm C expectations to the A/B rubric (every ask must be covered). */
export function mergeArmCRubric(rubric: RubricFile, armC: ArmCRubricFile): void {
  const byId = new Map(armC.expectations.map((e) => [e.ask_id, e.arm_c]));
  for (const exp of rubric.expectations) {
    const c = byId.get(exp.ask_id);
    if (!c) throw new Error(`Arm C rubric is missing ${exp.ask_id}`);
    exp.arm_c = c;
  }
}

export function parseTraceJsonl(text: string): AskRunTrace[] {
  const out: AskRunTrace[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as AskRunTrace);
  }
  return out;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let rubricPath = '';
  const tracePaths: string[] = [];
  let outPath = '';
  let rubricCPath = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--rubric') rubricPath = args[++i] ?? '';
    else if (args[i] === '--traces') tracePaths.push(args[++i] ?? '');
    else if (args[i] === '--out') outPath = args[++i] ?? '';
    else if (args[i] === '--rubric-c') rubricCPath = args[++i] ?? '';
  }
  if (!rubricPath || tracePaths.length === 0) {
    console.error('Usage: scorer.ts --rubric <expected-first-calls.json> --traces <traces.jsonl> [--traces ...] [--rubric-c <expected-first-calls-arm-c.json>] [--out <score.json>]');
    process.exit(2);
  }
  const rubric = JSON.parse(readFileSync(rubricPath, 'utf8')) as RubricFile;
  if (rubricCPath) mergeArmCRubric(rubric, JSON.parse(readFileSync(rubricCPath, 'utf8')) as ArmCRubricFile);
  const traces: AskRunTrace[] = [];
  for (const p of tracePaths) {
    traces.push(...parseTraceJsonl(readFileSync(p, 'utf8')));
  }
  const report = scoreAllTraces(rubric, traces);
  const serialized = JSON.stringify(report, null, 2) + '\n';
  if (outPath) {
    writeFileSync(outPath, serialized, 'utf8');
  } else {
    process.stdout.write(serialized);
  }
}
