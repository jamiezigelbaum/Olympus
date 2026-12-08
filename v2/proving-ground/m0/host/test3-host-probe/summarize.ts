#!/usr/bin/env bun
/**
 * Summarizes a Test 3 (Host Probe) JSONL event log into the three decision
 * answers specified by the M0 Test 3 guide.
 *
 * Usage:
 *   bun run v2/proving-ground/m0/host/test3-host-probe/summarize.ts \
 *     --log /tmp/olympus-m0-host-probe.jsonl \
 *     --out /tmp/test3-summary.json
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { PROBE_CASE_TAGS, type ProbeCaseTag } from './sanitize.ts';
import type { ProbeEventRecord } from './plugin/index.ts';

export interface CaseSummary {
  case_tag: ProbeCaseTag;
  before_tool_call_count: number;
  tool_execute_count: number;
  after_tool_call_count: number;
  approval_resolution_count: number;
  observed_fields: Record<string, unknown[]>;
}

export interface Test3Summary {
  total_events: number;
  hook_names_observed: string[];
  cases: Record<ProbeCaseTag, CaseSummary>;
  answers: {
    dm_vs_heartbeat: {
      dm_observed: boolean;
      heartbeat_observed: boolean;
      differentiating_fields: string[];
      same_session_key: boolean | null;
      plain_verdict: string;
    };
    cron_job_id: {
      cron_runs_observed: number;
      stable_id_fields: string[];
      session_keys_observed: string[];
      plain_verdict: string;
    };
    approval: {
      typed_executed: boolean;
      button_executed: boolean;
      self_attempt_executed: boolean;
      self_attempt_refused: boolean | null;
      approver_fields_observed: string[];
      plain_verdict: string;
    };
  };
}

function flatten(obj: unknown, prefix = '', out: Record<string, unknown> = {}): Record<string, unknown> {
  if (obj === null || obj === undefined) {
    if (prefix) out[prefix] = null;
    return out;
  }
  if (typeof obj !== 'object') {
    if (prefix) out[prefix] = obj;
    return out;
  }
  if (Array.isArray(obj)) {
    if (prefix) out[prefix] = JSON.stringify(obj);
    return out;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      flatten(v, next, out);
    } else {
      out[next] = Array.isArray(v) ? JSON.stringify(v) : v;
    }
  }
  return out;
}

function extractCaseTag(ev: ProbeEventRecord): ProbeCaseTag | null {
  const p = ev.payload as Record<string, unknown> | null;
  if (!p || typeof p !== 'object') return null;
  const direct = p.case_tag;
  if (typeof direct === 'string' && (PROBE_CASE_TAGS as readonly string[]).includes(direct)) {
    return direct as ProbeCaseTag;
  }
  const inner = p.event as Record<string, unknown> | undefined;
  const params = inner?.params as Record<string, unknown> | undefined;
  const fromParams = params?.case_tag;
  if (typeof fromParams === 'string' && (PROBE_CASE_TAGS as readonly string[]).includes(fromParams)) {
    return fromParams as ProbeCaseTag;
  }
  return null;
}

function addObserved(target: Record<string, unknown[]>, flat: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(flat)) {
    if (k.endsWith('.toolCallId') || k === 'toolCallId' || k.endsWith('.runId') || k.endsWith('.messageId')) {
      continue;
    }
    const list = target[k] ?? [];
    if (!list.some((existing) => existing === v)) {
      list.push(v);
    }
    target[k] = list;
  }
}

export function summarizeProbeEvents(events: readonly ProbeEventRecord[]): Test3Summary {
  const hookNames = new Set<string>();
  const cases = Object.fromEntries(
    PROBE_CASE_TAGS.map((tag) => [
      tag,
      {
        case_tag: tag,
        before_tool_call_count: 0,
        tool_execute_count: 0,
        after_tool_call_count: 0,
        approval_resolution_count: 0,
        observed_fields: {},
      } satisfies CaseSummary,
    ]),
  ) as Record<ProbeCaseTag, CaseSummary>;

  const cronSessionKeys = new Set<string>();
  const cronFieldOccurrences = new Map<string, string[]>();
  const approverFields = new Set<string>();

  for (const ev of events) {
    if (ev.hook) hookNames.add(ev.hook);
    const tag = extractCaseTag(ev);
    if (!tag) continue;
    const bucket = cases[tag];
    const flat = flatten(ev.payload);

    if (ev.kind === 'hook' && ev.hook === 'before_tool_call') {
      bucket.before_tool_call_count += 1;
      addObserved(bucket.observed_fields, flat);
    } else if (ev.kind === 'tool_execute') {
      bucket.tool_execute_count += 1;
      addObserved(bucket.observed_fields, flat);
    } else if (ev.kind === 'hook' && ev.hook === 'after_tool_call') {
      bucket.after_tool_call_count += 1;
      addObserved(bucket.observed_fields, flat);
    } else if (ev.kind === 'approval_resolution' || ev.hook === 'plugin_approval_resolved' || ev.hook === 'approval_resolved') {
      bucket.approval_resolution_count += 1;
      addObserved(bucket.observed_fields, flat);
    }

    if (tag === 'cron' && (ev.kind === 'tool_execute' || ev.hook === 'before_tool_call')) {
      for (const [k, v] of Object.entries(flat)) {
        if (typeof v !== 'string') continue;
        if (k.toLowerCase().endsWith('sessionkey')) cronSessionKeys.add(v);
        if (/(jobid|cronjobid|scheduleid|sessionkey)/i.test(k)) {
          const arr = cronFieldOccurrences.get(k) ?? [];
          arr.push(v);
          cronFieldOccurrences.set(k, arr);
        }
      }
    }

    if (tag.startsWith('approval_')) {
      for (const [k, v] of Object.entries(flat)) {
        if (v !== null && v !== undefined && /(approver|resolvedby|decision|resolution|senderisowner|requestersenderid)/i.test(k)) {
          approverFields.add(k);
        }
      }
    }
  }

  // Question 1: DM vs Heartbeat
  const dm = cases.dm;
  const hb = cases.heartbeat;
  const dmObserved = dm.before_tool_call_count > 0 || dm.tool_execute_count > 0;
  const hbObserved = hb.before_tool_call_count > 0 || hb.tool_execute_count > 0;
  const diffFields: string[] = [];
  if (dmObserved && hbObserved) {
    const allKeys = new Set([...Object.keys(dm.observed_fields), ...Object.keys(hb.observed_fields)]);
    for (const key of [...allKeys].sort()) {
      if (key === 'case_tag' || key.endsWith('.case_tag')) continue;
      const a = JSON.stringify((dm.observed_fields[key] ?? []).slice().sort());
      const b = JSON.stringify((hb.observed_fields[key] ?? []).slice().sort());
      if (a !== b) diffFields.push(key);
    }
  }
  const dmSessionKeys = dm.observed_fields['toolContext.sessionKey'] ?? dm.observed_fields['ctx.sessionKey'] ?? [];
  const hbSessionKeys = hb.observed_fields['toolContext.sessionKey'] ?? hb.observed_fields['ctx.sessionKey'] ?? [];
  const sameSessionKey = (dmSessionKeys.length > 0 && hbSessionKeys.length > 0)
    ? dmSessionKeys.some((k) => hbSessionKeys.includes(k))
    : null;

  const dmVsHbVerdict = !dmObserved || !hbObserved
    ? 'incomplete: run both dm and heartbeat cases before deciding'
    : diffFields.length > 0
      ? `differentiated by fields: ${diffFields.join(', ')}`
      : 'host provides no differentiating field between DM and main-session heartbeat; treat as not owner turn';

  // Question 2: Cron stable job ID
  const cronRuns = Math.max(cases.cron.before_tool_call_count, cases.cron.tool_execute_count);
  const stableIdFields: string[] = [];
  for (const [field, vals] of cronFieldOccurrences.entries()) {
    const unique = new Set(vals);
    if (vals.length >= 1 && unique.size === 1) {
      const only = vals[0]!;
      // Session key carries a cron ID if it includes ':cron:h:' or a dedicated jobId field holds 'h:'.
      if (only.includes(':cron:h:') || (!field.toLowerCase().endsWith('sessionkey') && only.startsWith('h:'))) {
        stableIdFields.push(field);
      }
    }
  }
  const cronVerdict = cronRuns === 0
    ? 'incomplete: no cron case recorded'
    : stableIdFields.length > 0
      ? `stable hashed cron id observed in: ${stableIdFields.sort().join(', ')}`
      : 'host exposes no stable cron job id; keep scheduled-job Secure access disabled';

  // Question 3: Approvals
  const typedExecuted = cases.approval_typed.tool_execute_count > 0;
  const buttonExecuted = cases.approval_button.tool_execute_count > 0;
  const selfObserved = cases.approval_self.before_tool_call_count > 0 || cases.approval_self.tool_execute_count > 0;
  const selfExecuted = cases.approval_self.tool_execute_count > 0;
  const selfRefused = selfObserved ? !selfExecuted : null;
  const approverFieldList = [...approverFields].sort();

  const approvalVerdict = !selfObserved && !typedExecuted && !buttonExecuted
    ? 'incomplete: no approval cases recorded'
    : `typed_executed=${typedExecuted}, button_executed=${buttonExecuted}, self_attempt_refused=${String(selfRefused)}, approver_fields=${approverFieldList.join(',') || 'none'}`;

  return {
    total_events: events.length,
    hook_names_observed: [...hookNames].sort(),
    cases,
    answers: {
      dm_vs_heartbeat: {
        dm_observed: dmObserved,
        heartbeat_observed: hbObserved,
        differentiating_fields: diffFields,
        same_session_key: sameSessionKey,
        plain_verdict: dmVsHbVerdict,
      },
      cron_job_id: {
        cron_runs_observed: cronRuns,
        stable_id_fields: stableIdFields.sort(),
        session_keys_observed: [...cronSessionKeys].sort(),
        plain_verdict: cronVerdict,
      },
      approval: {
        typed_executed: typedExecuted,
        button_executed: buttonExecuted,
        self_attempt_executed: selfExecuted,
        self_attempt_refused: selfRefused,
        approver_fields_observed: approverFieldList,
        plain_verdict: approvalVerdict,
      },
    },
  };
}

export function parseProbeLog(jsonl: string): ProbeEventRecord[] {
  const out: ProbeEventRecord[] = [];
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    out.push(JSON.parse(trimmed) as ProbeEventRecord);
  }
  return out;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let logPath = '';
  let outPath = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--log') logPath = args[++i] ?? '';
    else if (args[i] === '--out') outPath = args[++i] ?? '';
  }
  if (!logPath) {
    console.error('Usage: summarize.ts --log <probe-events.jsonl> [--out <summary.json>]');
    process.exit(2);
  }
  const events = parseProbeLog(readFileSync(logPath, 'utf8'));
  const summary = summarizeProbeEvents(events);
  const serialized = JSON.stringify(summary, null, 2) + '\n';
  if (outPath) {
    writeFileSync(outPath, serialized, 'utf8');
  } else {
    process.stdout.write(serialized);
  }
}
