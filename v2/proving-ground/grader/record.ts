/**
 * Milestone record assembly, repo line/limits metrics, OLS RSS slope,
 * protected-file SHA-256 checksums, P10 result-file ingestion, and strict
 * deep schema validator (Plan §14). Zero m0/ imports; zero status-field P10.
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { StatusResponse } from '../../packages/olympus/src/engine/api-types.ts';
import {
  VALID_FILTER_KEYS, VALID_MEDIA_KINDS, VALID_TARGET_STATES, VALID_TOOLS,
  type AskGradeResult, type CheckStatus, type StatusCounts,
} from './grade.ts';
import type { ProxyAuditResult } from './proxy.ts';

export interface P10TestResult {
  id: 'P10'; status: 'pass' | 'fail'; test_file: string; detail: string; run_at: string;
}
export interface MustHoldEntry {
  id: string; promise: string; status: CheckStatus;
  how_checked: string; detail: string; result_file?: string | null;
}
export interface TargetRow {
  id: string; name: string; measured: number | null; unit: string;
  sample_count: number; load: string; measurement_point: string;
}
export interface RssSample { ts_ms: number; rss_mb: number; }
export interface RssSlopeReport {
  samples: number; duration_sec: number; slope_mb_per_hour: number | null;
  start_rss_mb: number | null; end_rss_mb: number | null;
}
export interface MilestoneRecord {
  commit_sha: string; generated_at: string; must_hold: MustHoldEntry[];
  asks: {
    total: number; evidence: StatusCounts; answer: StatusCounts; first_tool: StatusCounts;
    kept_total: number; kept_evidence: StatusCounts; kept_answer: StatusCounts;
    open_total: number; open_evidence: StatusCounts; open_answer: StatusCounts;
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

const TARGET_ROWS: ReadonlyArray<[string, string, string]> = [
  ['P1', 'list latency p95', 'ms'], ['P2', 'read latency p95', 'ms'],
  ['P3', 'search latency p95', 'ms'], ['P4', 'answer latency p95', 'ms'],
  ['P5', 'freshness p95', 'ms'], ['P7', 'x bookmarks daily spend', 'microusd'],
  ['P11', 'direct send latency p95', 'ms'], ['P12', 'preemption cancel latency', 'ms'],
  ['P13', 'engine rss', 'mb'], ['P16', 'startup and dashboard p95', 'ms'],
  ['P19b', 'judge agreement', 'ratio'], ['P20', 'list/read tool selection', 'ratio'],
];
const CHECK_STATUSES = new Set<string>(['pass', 'fail', 'not_graded']);
const RANK_KEYS = new Set(['fts', 'vector', 'merge', 'rerank']);
const P10_KEYS = new Set(['id', 'status', 'test_file', 'detail', 'run_at']);
const MUST_HOLD_KEYS = new Set(['id', 'promise', 'status', 'how_checked', 'detail', 'result_file']);
const HELD_OUT_KEYS = new Set([
  'id', 'status', 'held_out', 'evidence', 'answer', 'first_tool_status',
  'question_word_count', 'language', 'expected_first_tool', 'tool_used',
  'filters_passed', 'target_item_kind', 'target_item_length', 'target_item_state',
  'ranks', 'elapsed_ms',
]);
const LANG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

const isObj = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0;
const round = (v: number, decimals = 4): number => { // number-ok: precision
  const f = 10 ** decimals; // number-ok: base 10
  return Math.round(v * f) / f;
};
const percentile = (values: readonly number[], p: number): number | null => {
  if (!values.length) {
    return null;
  }
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    s.length - 1,
    Math.max(0, Math.ceil((p / 100) * s.length) - 1), // number-ok: pct
  );
  return round(s[idx]!, 4); // number-ok: precision
};

function chk(err: string[], ok: unknown, tag: string): void {
  if (!ok) {
    err.push(tag);
  }
}

export function countStatuses(list: readonly CheckStatus[]): StatusCounts {
  let pass = 0;
  let fail = 0;
  let not_graded = 0;
  for (const s of list) {
    if (s === 'pass') {
      pass++;
    } else if (s === 'fail') {
      fail++;
    } else {
      not_graded++;
    }
  }
  return { pass, fail, not_graded };
}

export function loadP10Result(filePath: string): P10TestResult {
  if (!existsSync(filePath)) {
    throw new Error(`p10_result_missing:${filePath}`);
  }
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!isObj(raw)) {
    throw new Error('p10_result_invalid');
  }
  for (const k of Object.keys(raw)) {
    if (!P10_KEYS.has(k)) {
      throw new Error(`p10_result_unknown_field:${k}`);
    }
  }
  const ok =
    raw.id === 'P10' && (raw.status === 'pass' || raw.status === 'fail') &&
    isStr(raw.test_file) && isStr(raw.detail) && isStr(raw.run_at) &&
    Number.isFinite(Date.parse(raw.run_at));
  if (!ok) {
    throw new Error('p10_result_invalid_fields');
  }
  return raw as unknown as P10TestResult;
}

function walkTs(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) {
    return out;
  }
  for (const n of readdirSync(dir).sort()) {
    const f = join(dir, n);
    if (statSync(f).isDirectory()) {
      walkTs(f, out);
    } else if (n.endsWith('.ts')) {
      out.push(f);
    }
  }
  return out;
}

export function measurePackageLines(
  repoRoot: string, ceilings: Record<string, number>, threshold: number,
): MilestoneRecord['package_lines'] {
  const packages: Record<string, { lines: number; ceiling: number | null }> = {};
  const over: Array<{ path: string; lines: number }> = [];
  const groups = [
    ['packages', true], ['connectors', true], ['tools', true], ['proving-ground', false],
  ] as const;
  for (const [sub, perChild] of groups) {
    const base = join(repoRoot, 'v2', sub);
    if (!existsSync(base)) {
      continue;
    }
    const targets = perChild
      ? readdirSync(base).sort().map((n) => [join('v2', sub, n), join(base, n, 'src')] as const)
      : [[join('v2', sub), base] as const];
    for (const [pkg, scan] of targets) {
      let sum = 0;
      for (const f of walkTs(scan)) {
        const lines = readFileSync(f, 'utf8').split('\n').length;
        sum += lines;
        if (lines > threshold) {
          over.push({ path: relative(repoRoot, f), lines });
        }
      }
      packages[pkg] = { lines: sum, ceiling: ceilings[pkg] ?? null };
    }
  }
  return { packages, files_over_threshold: over, threshold_lines: threshold };
}

export function countNamedLimits(repoRoot: string): number | null {
  const p = join(repoRoot, 'v2', 'packages', 'memory-core', 'src', 'limits.ts');
  if (!existsSync(p)) {
    return null;
  }
  return (readFileSync(p, 'utf8').match(/^\s*[A-Z][A-Z0-9_]+\s*:/gm) ?? []).length;
}

export function computeRssSlope(samples: readonly RssSample[]): RssSlopeReport {
  if (!samples.length) {
    return {
      samples: 0, duration_sec: 0, slope_mb_per_hour: null, start_rss_mb: null, end_rss_mb: null,
    };
  }
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  const durSec = round((last.ts_ms - first.ts_ms) / 1000, 3); // number-ok: ms->sec
  if (samples.length < 2 || last.ts_ms <= first.ts_ms) {
    return {
      samples: samples.length, duration_sec: durSec, slope_mb_per_hour: null,
      start_rss_mb: first.rss_mb, end_rss_mb: last.rss_mb,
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
    samples: samples.length, duration_sec: durSec,
    slope_mb_per_hour: den > 0 ? round(num / den, 4) : null, // number-ok: precision
    start_rss_mb: first.rss_mb, end_rss_mb: last.rss_mb,
  };
}

export function hashProtectedFiles(
  repoRoot: string, listPath?: string,
): Record<string, string | null> {
  if (!listPath || !existsSync(listPath)) {
    return {};
  }
  const out: Record<string, string | null> = {};
  for (const raw of readFileSync(listPath, 'utf8').split('\n')) {
    const rel = raw.trim();
    if (!rel || rel.startsWith('#')) {
      continue;
    }
    const full = join(repoRoot, rel);
    out[rel] = existsSync(full)
      ? createHash('sha256').update(readFileSync(full)).digest('hex')
      : null;
  }
  return out;
}

export function buildMilestoneRecord(inp: {
  repoRoot: string; commitSha?: string; askResults: AskGradeResult[];
  status: StatusResponse; proxyAudit: ProxyAuditResult | null;
  p10Result: P10TestResult | null; p10ResultPath?: string;
  rssSamples: RssSample[]; protectedFilesList?: string;
  ceilings: Record<string, number>; longFileLines: number;
  loadLabel: string; measurementPoint: string;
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
  const p20Pass = browseGraded.filter((r) => r.first_tool_status === 'pass').length;
  const p20 = browseGraded.length > 0
    ? round(p20Pass / browseGraded.length, 4) // number-ok: prec
    : null;
  const vMap: Record<string, number[]> = {
    P1: byVerb('olympus_list'), P2: byVerb('olympus_read'),
    P3: byVerb('olympus_search'), P4: byVerb('olympus_answer'),
  };
  const rssPeak = inp.rssSamples.length ? Math.max(...inp.rssSamples.map((s) => s.rss_mb)) : null;
  const targets: TargetRow[] = TARGET_ROWS.map(([id, name, unit]) => {
    const base = { id, name, unit, load: inp.loadLabel, measurement_point: inp.measurementPoint };
    if (id in vMap) {
      return {
        ...base,
        measured: percentile(vMap[id]!, 95), // number-ok: p95
        sample_count: vMap[id]!.length,
      };
    }
    if (id === 'P20') {
      return { ...base, measured: p20, sample_count: browseGraded.length };
    }
    if (id === 'P13') {
      return {
        ...base,
        measured: rssPeak !== null ? round(rssPeak, 2) : null,
        sample_count: inp.rssSamples.length,
      };
    }
    return { ...base, measured: null, sample_count: 0 };
  });
  const p9Status: CheckStatus =
    inp.proxyAudit === null ? 'not_graded' : inp.proxyAudit.ok ? 'pass' : 'fail';
  const proxySecretFailed = inp.proxyAudit !== null && inp.proxyAudit.secret_leaks.length > 0;
  const p10Ready =
    inp.proxyAudit !== null &&
    inp.proxyAudit.requests_checked > 0 &&
    inp.p10Result?.status === 'pass';
  const p10Status: CheckStatus =
    proxySecretFailed || inp.p10Result?.status === 'fail'
      ? 'fail'
      : p10Ready ? 'pass' : 'not_graded';
  const keptEv = countStatuses(kept.map((r) => r.evidence));
  const keptAns = countStatuses(kept.map((r) => r.answer));
  const p18Status: CheckStatus =
    kept.length === 0 || keptEv.fail > 0 || keptAns.fail > 0
      ? 'fail'
      : keptEv.pass === kept.length && keptAns.pass === kept.length ? 'pass' : 'not_graded';
  const p9Detail = inp.proxyAudit
    ? `requests=${inp.proxyAudit.requests_checked} secret=${inp.proxyAudit.secret_leaks.length} ` +
      `forbidden=${inp.proxyAudit.forbidden_secure_leaks.length}`
    : 'no proxy log';
  const p10Detail =
    `proxy_reqs=${inp.proxyAudit?.requests_checked ?? 0} ` +
    `proxy_leaks=${inp.proxyAudit?.secret_leaks.length ?? 'unrun'} ` +
    `test=${inp.p10Result?.status ?? 'missing'}`;
  const mustHold: MustHoldEntry[] = [
    {
      id: 'P9', promise: 'Privacy rule and canary isolation', status: p9Status,
      how_checked: inp.proxyAudit
        ? 'recording proxy log vs canaries.json and /v1/status limits'
        : 'missing_proxy_log',
      detail: p9Detail,
    },
    {
      id: 'P10', promise: 'Secrets never indexed or released', status: p10Status,
      how_checked: 'proxy Secret canary audit + must-hold test result file',
      detail: p10Detail, result_file: inp.p10ResultPath ?? null,
    },
    {
      id: 'P18', promise: 'Confirmed ask list passes', status: p18Status,
      how_checked: 'structure-only /v1 evidence checks (answer prose not_graded)',
      detail:
        `evidence=${keptEv.pass}/${keptEv.fail}/${keptEv.not_graded} ` +
        `answer=${keptAns.pass}/${keptAns.fail}/${keptAns.not_graded}`,
    },
  ];
  return {
    commit_sha: sha, generated_at: new Date().toISOString(), must_hold: mustHold,
    asks: {
      total: inp.askResults.length,
      evidence: countStatuses(inp.askResults.map((r) => r.evidence)),
      answer: countStatuses(inp.askResults.map((r) => r.answer)),
      first_tool: countStatuses(inp.askResults.map((r) => r.first_tool_status)),
      kept_total: kept.length, kept_evidence: keptEv, kept_answer: keptAns,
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

function validCounts(v: unknown, expectedSum: number): boolean {
  if (!isObj(v)) {
    return false;
  }
  const keysOk = Object.keys(v).every((k) => k === 'pass' || k === 'fail' || k === 'not_graded');
  return keysOk && isInt(v.pass) && isInt(v.fail) && isInt(v.not_graded) &&
    v.pass + v.fail + v.not_graded === expectedSum;
}

function validRanks(v: unknown): boolean {
  if (v === null) {
    return true;
  }
  if (!isObj(v)) {
    return false;
  }
  return Object.entries(v).every(
    ([k, val]) => RANK_KEYS.has(k) && (val === null || (isInt(val) && val > 0)),
  );
}

function validAskRow(row: unknown): string | null {
  if (!isObj(row)) {
    return 'not_object';
  }
  for (const reqK of HELD_OUT_KEYS) {
    if (!(reqK in row)) {
      return `missing_${reqK}`;
    }
  }
  const filtersOk = isObj(row.filters_passed) &&
    Object.entries(row.filters_passed).every(
      ([k, v]) => VALID_FILTER_KEYS.has(k) && typeof v === 'boolean',
    );
  const kindOk = row.target_item_kind === null ||
    (typeof row.target_item_kind === 'string' && VALID_MEDIA_KINDS.has(row.target_item_kind));
  const stateOk = row.target_item_state === null ||
    (typeof row.target_item_state === 'string' && VALID_TARGET_STATES.has(row.target_item_state));
  const ok =
    isStr(row.id) && (row.status === 'kept' || row.status === 'open') &&
    typeof row.held_out === 'boolean' && CHECK_STATUSES.has(String(row.evidence)) &&
    CHECK_STATUSES.has(String(row.answer)) && CHECK_STATUSES.has(String(row.first_tool_status)) &&
    isInt(row.question_word_count) && isStr(row.language) && LANG_RE.test(row.language) &&
    VALID_TOOLS.has(row.expected_first_tool as never) &&
    (row.tool_used === null || VALID_TOOLS.has(row.tool_used as never)) &&
    filtersOk && kindOk && (row.target_item_length === null || isInt(row.target_item_length)) &&
    stateOk && validRanks(row.ranks) && typeof row.elapsed_ms === 'number' &&
    Number.isFinite(row.elapsed_ms);
  if (!ok) {
    return 'invalid_fields';
  }
  if (row.held_out && Object.keys(row).some((k) => !HELD_OUT_KEYS.has(k))) {
    return 'held_out_leak';
  }
  return null;
}

export function validateMilestoneRecord(
  rec: unknown,
  opts: { minRssSamples?: number; minRssDurationSec?: number; minTargetSamples?: number } = {},
): { ok: boolean; errors: string[] } {
  const err: string[] = [];
  const minRss = opts.minRssSamples ?? 2;
  const minSamples = opts.minTargetSamples ?? 1;
  if (!isObj(rec)) {
    return { ok: false, errors: ['root'] };
  }
  chk(err, isStr(rec.commit_sha), 'commit_sha');
  chk(
    err,
    isStr(rec.generated_at) && Number.isFinite(Date.parse(rec.generated_at)),
    'generated_at',
  );
  if (!Array.isArray(rec.must_hold) || !rec.must_hold.length) {
    err.push('must_hold');
  } else {
    const ids = new Set<string>();
    rec.must_hold.forEach((m, i) => {
      const ok =
        isObj(m) && Object.keys(m).every((k) => MUST_HOLD_KEYS.has(k)) &&
        isStr(m.id) && isStr(m.promise) && CHECK_STATUSES.has(String(m.status)) &&
        isStr(m.how_checked) && isStr(m.detail) &&
        (m.result_file === undefined || m.result_file === null || isStr(m.result_file));
      chk(err, ok, `must_hold[${i}]`);
      if (ok) {
        ids.add((m as Record<string, string>).id!);
      }
    });
    for (const reqId of ['P9', 'P10', 'P18']) {
      chk(err, ids.has(reqId), `must_hold.missing_${reqId}`);
    }
  }
  if (!isObj(rec.asks) || !Array.isArray(rec.asks.results) || !rec.asks.results.length) {
    err.push('asks');
  } else {
    const a = rec.asks;
    const results = rec.asks.results as unknown[];
    const totOk = isInt(a.total) && isInt(a.kept_total) && isInt(a.open_total) &&
      a.total === results.length && a.kept_total + a.open_total === a.total;
    chk(err, totOk, 'asks.totals');
    chk(err, validCounts(a.evidence, Number(a.total)), 'asks.evidence');
    chk(err, validCounts(a.answer, Number(a.total)), 'asks.answer');
    chk(err, validCounts(a.first_tool, Number(a.total)), 'asks.first_tool');
    chk(err, validCounts(a.kept_evidence, Number(a.kept_total)), 'asks.kept_evidence');
    chk(err, validCounts(a.kept_answer, Number(a.kept_total)), 'asks.kept_answer');
    chk(err, validCounts(a.open_evidence, Number(a.open_total)), 'asks.open_evidence');
    chk(err, validCounts(a.open_answer, Number(a.open_total)), 'asks.open_answer');
    results.forEach((row, i) => {
      const e = validAskRow(row);
      chk(err, e === null, `asks.results[${i}].${e}`);
    });
  }
  if (!Array.isArray(rec.targets) || !rec.targets.length) {
    err.push('targets');
  } else {
    const tIds = new Set<string>();
    let measured = 0;
    rec.targets.forEach((t, i) => {
      const ok =
        isObj(t) && isStr(t.id) && isStr(t.name) && isStr(t.unit) && isStr(t.load) &&
        isStr(t.measurement_point) && isInt(t.sample_count) &&
        (t.measured === null || (typeof t.measured === 'number' && Number.isFinite(t.measured)));
      if (!ok) {
        err.push(`targets[${i}]`);
        return;
      }
      const row = t as Record<string, unknown>;
      const samples = row.sample_count as number;
      chk(err, !('passed' in row), `targets[${i}].passed`);
      chk(err, row.measured !== null || samples === 0, `targets[${i}].unmeasured_samples`);
      if (row.measured !== null) {
        measured++;
        chk(err, samples >= minSamples, `targets[${i}].min_samples`);
      }
      tIds.add(row.id as string);
    });
    chk(err, measured > 0 || minSamples === 0, 'targets.none_measured');
    for (const [id] of TARGET_ROWS) {
      chk(err, tIds.has(id), `targets.missing_${id}`);
    }
  }
  const pl = rec.package_lines;
  const plOk =
    isObj(pl) && isObj(pl.packages) && Object.keys(pl.packages).length > 0 &&
    Array.isArray(pl.files_over_threshold) && isInt(pl.threshold_lines) && pl.threshold_lines > 0;
  chk(err, plOk, 'package_lines');
  if (plOk) {
    for (const [k, v] of Object.entries(pl.packages as Record<string, unknown>)) {
      const okPkg = isObj(v) && isInt(v.lines) && (v.ceiling === null || isInt(v.ceiling));
      chk(err, okPkg, `package_lines.${k}`);
    }
    for (const f of pl.files_over_threshold as unknown[]) {
      chk(err, isObj(f) && isStr(f.path) && isInt(f.lines), 'package_lines.files_over_threshold');
    }
  }
  chk(err, isInt(rec.named_limits_count) && rec.named_limits_count > 0, 'named_limits_count');
  const rss = rec.indexing_rss_slope;
  const rssOk =
    isObj(rss) && isInt(rss.samples) && rss.samples >= minRss &&
    typeof rss.duration_sec === 'number' && Number.isFinite(rss.duration_sec) &&
    rss.duration_sec > 0 &&
    (opts.minRssDurationSec === undefined || rss.duration_sec >= opts.minRssDurationSec) &&
    typeof rss.slope_mb_per_hour === 'number' && Number.isFinite(rss.slope_mb_per_hour) &&
    typeof rss.start_rss_mb === 'number' && rss.start_rss_mb > 0 &&
    typeof rss.end_rss_mb === 'number' && rss.end_rss_mb > 0;
  chk(err, rssOk, 'indexing_rss_slope');
  const prot = rec.protected_file_checksums;
  const protOk = isObj(prot) && Object.keys(prot).length > 0 &&
    Object.values(prot).every((v) => typeof v === 'string' && /^[a-f0-9]{64}$/i.test(v));
  chk(err, protOk, 'protected_file_checksums');
  return { ok: err.length === 0, errors: [...new Set(err)] };
}
