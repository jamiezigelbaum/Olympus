/**
 * Wall 1 & Wall 4 (Milestone record): data table of milestone targets with
 * sample/window/source evidence, SHA-256 checksum computation & disk verification,
 * P10 store-test ingestion (proxy proves P9, not P10), and Ajv validation.
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { StatusResponse } from '../../packages/olympus/src/engine/api-types.ts';
import { sameNumber } from './compare.ts';
import type { AskGradeResult, CheckStatus, StatusCounts } from './grade.ts';
import type { ProxyAuditResult } from './proxy.ts';
import { assertSchema, checkSchema, validateP10Doc, validateRecordDoc } from './schema.ts';

export interface P10TestResult {
  id: 'P10';
  status: 'pass' | 'fail';
  test_file: string;
  detail: string;
  run_at: string;
}
export interface MustHoldEntry {
  id: string;
  promise: string;
  status: CheckStatus;
  how_checked: string;
  detail: string;
  result_file?: string | null;
}
export interface TargetSpec {
  readonly id: string;
  readonly name: string;
  readonly unit: string;
  readonly min_samples: number;
  readonly min_window_sec?: number;
  readonly source_file: string;
}
export interface TargetRow {
  id: string;
  name: string;
  measured: number | null;
  unit: string;
  sample_count: number;
  load: string;
  measurement_point: string;
  source_file?: string;
}
export interface RssSample {
  ts_ms: number;
  rss_mb: number;
}
export interface RssSlopeReport {
  samples: number;
  duration_sec: number;
  slope_mb_per_hour: number | null;
  start_rss_mb: number | null;
  end_rss_mb: number | null;
}
export interface MilestoneRecord {
  commit_sha: string;
  generated_at: string;
  must_hold: MustHoldEntry[];
  asks: {
    total: number;
    evidence: StatusCounts;
    answer: StatusCounts;
    first_tool: StatusCounts;
    kept_total: number;
    kept_evidence: StatusCounts;
    kept_answer: StatusCounts;
    open_total: number;
    open_evidence: StatusCounts;
    open_answer: StatusCounts;
    results: AskGradeResult[];
  };
  targets: TargetRow[];
  package_lines: {
    packages: Record<string, { lines: number; ceiling: number | null }>;
    files_over_threshold: Array<{ path: string; lines: number }>;
    threshold_lines: number;
  };
  named_limits_count: number | null;
  indexing_rss_slope: RssSlopeReport;
  protected_file_checksums: Record<string, string | null>;
}

const mkTarget = (
  id: string,
  name: string,
  unit: string,
  min_samples: number,
  source_file: string,
  min_window_sec?: number,
): TargetSpec => ({ id, name, unit, min_samples, source_file, min_window_sec });

export const MILESTONE_TARGETS: readonly TargetSpec[] = [
  mkTarget('P1', 'list latency p95', 'ms', 100, 'grader:asks'), // number-ok: plan §2 min samples
  mkTarget('P2', 'read latency p95', 'ms', 100, 'grader:asks'), // number-ok: plan §2 min samples
  mkTarget('P3', 'search latency p95', 'ms', 50, 'grader:asks'), // number-ok: plan §2 min samples
  mkTarget('P4', 'answer latency p95', 'ms', 50, 'grader:asks'), // number-ok: plan §2 min samples
  mkTarget('P5', 'freshness p95', 'ms', 50, 'freshness.json'), // number-ok: plan §2 min samples
  mkTarget('P7', 'x bookmarks daily spend', 'microusd', 1, 'status:spending'),
  mkTarget('P11', 'direct send latency p95', 'ms', 1, 'direct-send.json'),
  mkTarget('P12', 'preemption cancel latency', 'ms', 1, 'preemption.json'),
  mkTarget('P13', 'engine rss', 'mb', 2, 'rss-log.json', 7200), // number-ok: plan §2 2h RSS window
  mkTarget('P16', 'startup and dashboard p95', 'ms', 50, 'startup.json'), // number-ok: plan §2 min samples
  mkTarget('P19b', 'judge agreement', 'ratio', 1, 'judge-agreement.json'),
  mkTarget('P20', 'list/read tool selection', 'ratio', 1, 'grader:transcript'),
];

const round = (v: number, d = 4): number => Math.round(v * 10 ** d) / 10 ** d; // number-ok: base 10 precision
const percentile = (vals: readonly number[], p: number): number | null => {
  if (!vals.length) return null;
  const s = [...vals].sort((a, b) => a - b);
  return round(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!, 4); // number-ok: pct
};
const sha256File = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

export function countStatuses(list: readonly CheckStatus[]): StatusCounts {
  const c: StatusCounts = { pass: 0, fail: 0, not_graded: 0 };
  for (const s of list) c[s]++;
  return c;
}

export function loadP10Result(filePath: string): P10TestResult {
  if (!existsSync(filePath)) throw new Error(`p10_result_missing:${filePath}`);
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  assertSchema(validateP10Doc, raw, 'p10_result_invalid');
  const doc = raw as P10TestResult;
  if (!Number.isFinite(Date.parse(doc.run_at))) throw new Error('p10_result_invalid_run_at');
  return doc;
}

function walkTs(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir).sort()) {
    const f = join(dir, n);
    if (statSync(f).isDirectory()) walkTs(f, out);
    else if (n.endsWith('.ts')) out.push(f);
  }
  return out;
}

export function measurePackageLines(
  repoRoot: string,
  ceilings: Record<string, number>,
  threshold: number,
): MilestoneRecord['package_lines'] {
  const packages: Record<string, { lines: number; ceiling: number | null }> = {};
  const over: Array<{ path: string; lines: number }> = [];
  for (const [sub, perChild] of [
    ['packages', true],
    ['connectors', true],
    ['tools', true],
    ['proving-ground', false],
  ] as const) {
    const base = join(repoRoot, 'v2', sub);
    if (!existsSync(base)) continue;
    const targets = perChild
      ? readdirSync(base)
          .sort()
          .map((n) => [join('v2', sub, n), join(base, n, 'src')] as const)
      : [[join('v2', sub), base] as const];
    for (const [pkg, scan] of targets) {
      let sum = 0;
      for (const f of walkTs(scan)) {
        const lines = readFileSync(f, 'utf8').split('\n').length;
        sum += lines;
        if (lines > threshold) over.push({ path: relative(repoRoot, f), lines });
      }
      packages[pkg] = { lines: sum, ceiling: ceilings[pkg] ?? null };
    }
  }
  return { packages, files_over_threshold: over, threshold_lines: threshold };
}

export function countNamedLimits(repoRoot: string): number | null {
  const p = join(repoRoot, 'v2', 'packages', 'memory-core', 'src', 'limits.ts');
  return existsSync(p)
    ? (readFileSync(p, 'utf8').match(/^\s*[A-Z][A-Z0-9_]+\s*:/gm) ?? []).length
    : null;
}

export function computeRssSlope(samples: readonly RssSample[]): RssSlopeReport {
  if (!samples.length)
    return {
      samples: 0,
      duration_sec: 0,
      slope_mb_per_hour: null,
      start_rss_mb: null,
      end_rss_mb: null,
    };
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  const durSec = round((last.ts_ms - first.ts_ms) / 1000, 3); // number-ok: ms->sec
  if (samples.length < 2 || last.ts_ms <= first.ts_ms) {
    return {
      samples: samples.length,
      duration_sec: durSec,
      slope_mb_per_hour: null,
      start_rss_mb: first.rss_mb,
      end_rss_mb: last.rss_mb,
    };
  }
  const xs = samples.map((s) => (s.ts_ms - first.ts_ms) / 3_600_000); // number-ok: ms/hr
  const ys = samples.map((s) => s.rss_mb);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0;
  let den = 0;
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i]! - mx;
    num += dx * (ys[i]! - my);
    den += dx * dx;
  }
  return {
    samples: samples.length,
    duration_sec: durSec,
    slope_mb_per_hour: den > 0 ? round(num / den, 4) : null, // number-ok: precision
    start_rss_mb: first.rss_mb,
    end_rss_mb: last.rss_mb,
  };
}

export function hashProtectedFiles(
  repoRoot: string,
  listPath?: string,
): Record<string, string | null> {
  if (!listPath || !existsSync(listPath)) return {};
  const out: Record<string, string | null> = {};
  for (const raw of readFileSync(listPath, 'utf8').split('\n')) {
    const rel = raw.trim();
    if (!rel || rel.startsWith('#')) continue;
    const full = join(repoRoot, rel);
    out[rel] = existsSync(full) ? sha256File(full) : null;
  }
  return out;
}

export function buildMilestoneRecord(inp: {
  repoRoot: string;
  commitSha?: string;
  askResults: AskGradeResult[];
  status: StatusResponse;
  proxyAudit: ProxyAuditResult | null;
  p10Result: P10TestResult | null;
  p10ResultPath?: string;
  rssSamples: RssSample[];
  protectedFilesList?: string;
  ceilings: Record<string, number>;
  longFileLines: number;
  loadLabel: string;
  measurementPoint: string;
}): MilestoneRecord {
  const sha =
    inp.commitSha ?? execSync('git rev-parse HEAD', { cwd: inp.repoRoot, encoding: 'utf8' }).trim();
  const kept = inp.askResults.filter((r) => r.status === 'kept');
  const open = inp.askResults.filter((r) => r.status === 'open');
  const byVerb = (t: string) =>
    inp.askResults.filter((r) => r.expected_first_tool === t).map((r) => r.elapsed_ms);
  const browseGraded = inp.askResults.filter(
    (r) =>
      (r.expected_first_tool === 'olympus_list' || r.expected_first_tool === 'olympus_read') &&
      r.first_tool_status !== 'not_graded',
  );
  const p20 = browseGraded.length
    ? round(
        browseGraded.filter((r) => r.first_tool_status === 'pass').length / browseGraded.length,
        4,
      ) // number-ok: prec
    : null;
  const vMap: Record<string, number[]> = {
    P1: byVerb('olympus_list'),
    P2: byVerb('olympus_read'),
    P3: byVerb('olympus_search'),
    P4: byVerb('olympus_answer'),
  };
  const rssPeak = inp.rssSamples.length ? Math.max(...inp.rssSamples.map((s) => s.rss_mb)) : null;
  const targets: TargetRow[] = MILESTONE_TARGETS.map((spec) => {
    const base = {
      id: spec.id,
      name: spec.name,
      unit: spec.unit,
      load: inp.loadLabel,
      measurement_point: inp.measurementPoint,
      source_file: spec.source_file,
    };
    if (spec.id in vMap)
      return {
        ...base,
        measured: percentile(vMap[spec.id]!, 95),
        sample_count: vMap[spec.id]!.length,
      }; // number-ok: p95
    if (spec.id === 'P20') return { ...base, measured: p20, sample_count: browseGraded.length };
    if (spec.id === 'P13')
      return {
        ...base,
        measured: rssPeak !== null ? round(rssPeak, 2) : null,
        sample_count: inp.rssSamples.length,
      };
    return { ...base, measured: null, sample_count: 0 };
  });
  const keptEv = countStatuses(kept.map((r) => r.evidence));
  const keptAns = countStatuses(kept.map((r) => r.answer));
  const p18Status: CheckStatus =
    !kept.length || keptEv.fail > 0 || keptAns.fail > 0
      ? 'fail'
      : keptEv.pass === kept.length && keptAns.pass === kept.length
        ? 'pass'
        : 'not_graded';
  return {
    commit_sha: sha,
    generated_at: new Date().toISOString(),
    must_hold: [
      {
        id: 'P9',
        promise: 'Privacy rule and canary isolation',
        status: inp.proxyAudit === null ? 'not_graded' : inp.proxyAudit.ok ? 'pass' : 'fail',
        how_checked: inp.proxyAudit
          ? 'recording proxy log vs canaries.json and /v1/status limits'
          : 'missing_proxy_log',
        detail: inp.proxyAudit
          ? `requests=${inp.proxyAudit.requests_checked} secret=${inp.proxyAudit.secret_leaks.length} forbidden=${inp.proxyAudit.forbidden_secure_leaks.length}`
          : 'no proxy log',
      },
      {
        id: 'P10',
        promise: 'Secrets never indexed or released',
        status: inp.p10Result === null ? 'not_graded' : inp.p10Result.status,
        how_checked: 'must-hold store raw-bytes test result file',
        detail: inp.p10Result
          ? `${inp.p10Result.test_file}:${inp.p10Result.status} (${inp.p10Result.detail})`
          : 'missing_p10_result_file',
        result_file: inp.p10ResultPath ?? null,
      },
      {
        id: 'P18',
        promise: 'Confirmed ask list passes',
        status: p18Status,
        how_checked: 'structure-only /v1 evidence checks (answer prose not_graded)',
        detail: `evidence=${keptEv.pass}/${keptEv.fail}/${keptEv.not_graded} answer=${keptAns.pass}/${keptAns.fail}/${keptAns.not_graded}`,
      },
    ],
    asks: {
      total: inp.askResults.length,
      evidence: countStatuses(inp.askResults.map((r) => r.evidence)),
      answer: countStatuses(inp.askResults.map((r) => r.answer)),
      first_tool: countStatuses(inp.askResults.map((r) => r.first_tool_status)),
      kept_total: kept.length,
      kept_evidence: keptEv,
      kept_answer: keptAns,
      open_total: open.length,
      open_evidence: countStatuses(open.map((r) => r.evidence)),
      open_answer: countStatuses(open.map((r) => r.answer)),
      results: inp.askResults,
    },
    targets,
    package_lines: measurePackageLines(inp.repoRoot, inp.ceilings, inp.longFileLines),
    named_limits_count: countNamedLimits(inp.repoRoot),
    indexing_rss_slope: computeRssSlope(inp.rssSamples),
    protected_file_checksums: hashProtectedFiles(inp.repoRoot, inp.protectedFilesList),
  };
}

export type RecordValidationStatus = 'pass' | 'incomplete' | 'fail';

export function validateMilestoneRecord(
  raw: unknown,
  opts: {
    repoRoot?: string;
    minRssSamples?: number;
    minRssDurationSec?: number;
    minTargetSamples?: number;
  } = {},
): { ok: boolean; status: RecordValidationStatus; errors: string[]; incomplete: string[] } {
  const schemaErrs = checkSchema(validateRecordDoc, raw);
  if (schemaErrs.length) return { ok: false, status: 'fail', errors: schemaErrs, incomplete: [] };
  const rec = raw as MilestoneRecord;
  const err: string[] = [];
  const incomplete: string[] = [];
  const minRss = opts.minRssSamples ?? 2;
  const minSamples = opts.minTargetSamples ?? 1;

  if (!Number.isFinite(Date.parse(rec.generated_at))) err.push('generated_at');
  const mhIds = new Set(rec.must_hold.map((m) => m.id));
  for (const id of ['P9', 'P10', 'P18']) if (!mhIds.has(id)) err.push(`must_hold.missing_${id}`);

  const a = rec.asks;
  if (!sameNumber(a.results.length, a.total) || !sameNumber(a.total, a.kept_total + a.open_total))
    err.push('asks.totals');
  for (const [counts, exp, tag] of [
    [a.evidence, a.total, 'asks.evidence'],
    [a.answer, a.total, 'asks.answer'],
    [a.first_tool, a.total, 'asks.first_tool'],
    [a.kept_evidence, a.kept_total, 'asks.kept_evidence'],
    [a.kept_answer, a.kept_total, 'asks.kept_answer'],
    [a.open_evidence, a.open_total, 'asks.open_evidence'],
    [a.open_answer, a.open_total, 'asks.open_answer'],
  ] as const) {
    if (!sameNumber(exp, counts.pass + counts.fail + counts.not_graded)) err.push(tag);
  }

  const byId = new Map(rec.targets.map((t) => [t.id, t]));
  let measuredCount = 0;
  for (const row of rec.targets) {
    if (row.measured === null) {
      if (!sameNumber(0, row.sample_count)) err.push(`targets.${row.id}.unmeasured_samples`);
    } else {
      measuredCount++;
      if (row.sample_count < minSamples) err.push(`targets.${row.id}.min_samples`);
    }
  }
  if (measuredCount === 0 && minSamples > 0) err.push('targets.none_measured');

  for (const spec of MILESTONE_TARGETS) {
    const row = byId.get(spec.id);
    if (!row) {
      err.push(`targets.missing_${spec.id}`);
      continue;
    }
    if (row.measured === null) incomplete.push(`targets.${spec.id}.unmeasured`);
    else if (row.sample_count < spec.min_samples)
      incomplete.push(`targets.${spec.id}.below_min_samples`);
    if (
      spec.min_window_sec !== undefined &&
      rec.indexing_rss_slope.duration_sec < spec.min_window_sec
    ) {
      incomplete.push(`targets.${spec.id}.below_min_window`);
    }
  }
  if (rec.indexing_rss_slope.samples < minRss) err.push('indexing_rss_slope.min_samples');
  if (
    opts.minRssDurationSec !== undefined &&
    rec.indexing_rss_slope.duration_sec < opts.minRssDurationSec
  ) {
    err.push('indexing_rss_slope.min_duration');
  }
  if (opts.repoRoot) {
    for (const [rel, expected] of Object.entries(rec.protected_file_checksums)) {
      const full = join(opts.repoRoot, rel);
      if (!expected || !existsSync(full) || sha256File(full) !== expected.toLowerCase()) {
        err.push(`protected_file_checksum_mismatch:${rel}`);
      }
    }
  } else {
    incomplete.push('protected_file_checksums.unverified_no_repo_root');
  }

  if (err.length) return { ok: false, status: 'fail', errors: [...new Set(err)], incomplete };
  if (incomplete.length) return { ok: true, status: 'incomplete', errors: [], incomplete };
  return { ok: true, status: 'pass', errors: [], incomplete: [] };
}
