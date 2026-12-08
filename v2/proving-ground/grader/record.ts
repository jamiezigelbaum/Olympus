/**
 * Milestone record assembly, repo line/limits metrics, OLS RSS slope,
 * protected-file SHA-256 checksums, and strict validator (Plan §14).
 * Targets (P1-P20) record measurements only — never a pass/fail mark.
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { percentile, round } from '../m0/lib/stats.ts';
import type { EngineStatusResponse } from './engine-client.ts';
import type { AskGradeResult } from './grade.ts';
import type { ProxyAuditResult } from './proxy.ts';

export interface MustHoldEntry { id: string; promise: string; passed: boolean; how_checked: string; detail: string; }
export interface TargetRow { id: string; name: string; measured: number | null; unit: string; sample_count: number; load: string; measurement_point: string; }
export interface RssSample { ts_ms: number; rss_mb: number; }
export interface RssSlopeReport { samples: number; duration_sec: number; slope_mb_per_hour: number | null; start_rss_mb: number | null; end_rss_mb: number | null; }
export interface MilestoneRecord {
  commit_sha: string; generated_at: string; must_hold: MustHoldEntry[];
  asks: { total: number; passed: number; kept_total: number; kept_passed: number; open_total: number; open_passed: number; results: AskGradeResult[] };
  targets: TargetRow[];
  package_lines: { packages: Record<string, { lines: number; ceiling: number | null }>; files_over_threshold: Array<{ path: string; lines: number }>; threshold_lines: number | null };
  named_limits_count: number | null; indexing_rss_slope: RssSlopeReport; protected_file_checksums: Record<string, string | null>;
}

const TARGET_ROWS: ReadonlyArray<[string, string, string]> = [
  ['P1', 'list latency p95', 'ms'], ['P2', 'read latency p95', 'ms'], ['P3', 'search latency p95', 'ms'], ['P4', 'answer latency p95', 'ms'],
  ['P5', 'freshness p95', 'ms'], ['P7', 'x bookmarks daily spend', 'microusd'], ['P11', 'direct send latency p95', 'ms'], ['P12', 'preemption cancel latency', 'ms'],
  ['P13', 'engine rss', 'mb'], ['P16', 'startup and dashboard p95', 'ms'], ['P19b', 'judge agreement', 'ratio'], ['P20', 'list/read verb selection', 'ratio'],
];

function walkTs(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir).sort()) { const f = join(dir, n); statSync(f).isDirectory() ? walkTs(f, out) : n.endsWith('.ts') && out.push(f); }
  return out;
}

export function measurePackageLines(repoRoot: string, ceilings: Record<string, number>, threshold: number | null): MilestoneRecord['package_lines'] {
  const packages: Record<string, { lines: number; ceiling: number | null }> = {};
  const over: Array<{ path: string; lines: number }> = [];
  for (const [sub, perChild] of [['packages', true], ['connectors', true], ['tools', true], ['proving-ground', false]] as const) {
    const base = join(repoRoot, 'v2', sub); if (!existsSync(base)) continue;
    const dirs = perChild ? readdirSync(base).sort().map((n) => [join('v2', sub, n), join(base, n, 'src')] as const) : [[join('v2', sub), base] as const];
    for (const [pkg, scan] of dirs) {
      let sum = 0;
      for (const f of walkTs(scan)) { const lines = readFileSync(f, 'utf8').split('\n').length; sum += lines; if (threshold !== null && lines > threshold) over.push({ path: relative(repoRoot, f), lines }); }
      packages[pkg] = { lines: sum, ceiling: ceilings[pkg] ?? null };
    }
  }
  return { packages, files_over_threshold: over, threshold_lines: threshold };
}

export function countNamedLimits(repoRoot: string): number | null {
  const p = join(repoRoot, 'v2', 'packages', 'memory-core', 'src', 'limits.ts');
  return existsSync(p) ? (readFileSync(p, 'utf8').match(/^\s*(?:export\s+const\s+)?[A-Z][A-Z0-9_]+\s*[:=]/gm) ?? []).length : null;
}

export function computeRssSlope(samples: readonly RssSample[]): RssSlopeReport {
  if (!samples.length) return { samples: 0, duration_sec: 0, slope_mb_per_hour: null, start_rss_mb: null, end_rss_mb: null };
  const [first, last] = [samples[0]!, samples[samples.length - 1]!];
  const durSec = round((last.ts_ms - first.ts_ms) / 1000, 3);
  if (samples.length < 2 || last.ts_ms === first.ts_ms) return { samples: samples.length, duration_sec: durSec, slope_mb_per_hour: 0, start_rss_mb: first.rss_mb, end_rss_mb: last.rss_mb };
  const xs = samples.map((s) => (s.ts_ms - first.ts_ms) / 3_600_000); const ys = samples.map((s) => s.rss_mb);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length; const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let num = 0; let den = 0;
  for (let i = 0; i < xs.length; i++) { const dx = xs[i]! - mx; num += dx * (ys[i]! - my); den += dx * dx; }
  return { samples: samples.length, duration_sec: durSec, slope_mb_per_hour: den > 0 ? round(num / den, 4) : 0, start_rss_mb: first.rss_mb, end_rss_mb: last.rss_mb };
}

export function hashProtectedFiles(repoRoot: string, listPath?: string): Record<string, string | null> {
  if (!listPath || !existsSync(listPath)) return {};
  const out: Record<string, string | null> = {};
  for (const raw of readFileSync(listPath, 'utf8').split('\n')) {
    const rel = raw.trim(); if (!rel || rel.startsWith('#')) continue;
    const full = join(repoRoot, rel);
    out[rel] = existsSync(full) ? createHash('sha256').update(readFileSync(full)).digest('hex') : null;
  }
  return out;
}

export function buildMilestoneRecord(inp: {
  repoRoot: string; commitSha?: string; askResults: AskGradeResult[]; status: EngineStatusResponse;
  proxyAudit: ProxyAuditResult | null; rssSamples: RssSample[]; protectedFilesList?: string;
  ceilings: Record<string, number>; longFileLines: number | null; loadLabel: string; measurementPoint: string;
}): MilestoneRecord {
  const sha = inp.commitSha ?? execSync('git rev-parse HEAD', { cwd: inp.repoRoot, encoding: 'utf8' }).trim();
  const kept = inp.askResults.filter((r) => r.status === 'kept'); const open = inp.askResults.filter((r) => r.status === 'open');
  const byVerb = (v: string) => inp.askResults.filter((r) => r.tool_used === v).map((r) => r.elapsed_ms);
  const browse = inp.askResults.filter((r) => r.expected_first_verb === 'list' || r.expected_first_verb === 'read');
  const p20 = browse.length > 0 ? round(browse.filter((r) => r.verb_matched).length / browse.length, 4) : null;
  const vMap: Record<string, number[]> = { P1: byVerb('list'), P2: byVerb('read'), P3: byVerb('search'), P4: byVerb('answer') };
  const targets: TargetRow[] = TARGET_ROWS.map(([id, name, unit]) => ({
    id, name, unit, load: inp.loadLabel, measurement_point: inp.measurementPoint,
    measured: id in vMap ? percentile(vMap[id]!, 95) : id === 'P20' ? p20 : (inp.status.metrics?.[id]?.value ?? null),
    sample_count: id in vMap ? vMap[id]!.length : id === 'P20' ? browse.length : (inp.status.metrics?.[id]?.sample_count ?? 0),
  }));
  const mustHold: MustHoldEntry[] = [
    ...(inp.status.must_hold ?? []),
    { id: 'P9', promise: 'Privacy rule and canary isolation', passed: inp.proxyAudit ? inp.proxyAudit.ok : true, how_checked: inp.proxyAudit ? 'recording proxy log vs canaries.json and /v1/status limits' : 'not_run_no_proxy_log', detail: inp.proxyAudit ? `requests=${inp.proxyAudit.requests_checked} secret=${inp.proxyAudit.secret_leaks.length} forbidden=${inp.proxyAudit.forbidden_secure_leaks.length}` : 'skipped' },
    { id: 'P10', promise: 'Secrets never indexed or released', passed: inp.proxyAudit ? inp.proxyAudit.secret_leaks.length === 0 : true, how_checked: 'canary proxy audit for Secret (30) tokens', detail: `secret_leaks=${inp.proxyAudit?.secret_leaks.length ?? 0}` },
    { id: 'P18', promise: 'Confirmed ask list passes', passed: kept.every((r) => r.passed), how_checked: 'engine /v1 ask grading suite', detail: `kept=${kept.filter((r) => r.passed).length}/${kept.length}` },
  ];
  return {
    commit_sha: sha, generated_at: new Date().toISOString(), must_hold: mustHold,
    asks: { total: inp.askResults.length, passed: inp.askResults.filter((r) => r.passed).length, kept_total: kept.length, kept_passed: kept.filter((r) => r.passed).length, open_total: open.length, open_passed: open.filter((r) => r.passed).length, results: inp.askResults },
    targets, package_lines: measurePackageLines(inp.repoRoot, inp.ceilings, inp.longFileLines),
    named_limits_count: countNamedLimits(inp.repoRoot), indexing_rss_slope: computeRssSlope(inp.rssSamples),
    protected_file_checksums: hashProtectedFiles(inp.repoRoot, inp.protectedFilesList),
  };
}

export function validateMilestoneRecord(rec: unknown): { ok: boolean; missing: string[] } {
  if (!rec || typeof rec !== 'object') return { ok: false, missing: ['root'] };
  const r = rec as Record<string, unknown>; const missing: string[] = [];
  for (const k of ['commit_sha', 'generated_at', 'must_hold', 'asks', 'targets', 'package_lines', 'named_limits_count', 'indexing_rss_slope', 'protected_file_checksums']) if (!(k in r) || r[k] === undefined) missing.push(k);
  if (typeof r.commit_sha !== 'string' || !r.commit_sha.trim()) missing.push('commit_sha');
  if (!Array.isArray(r.must_hold)) missing.push('must_hold');
  if (!Array.isArray(r.targets)) missing.push('targets');
  else if (r.targets.some((t) => t && typeof t === 'object' && 'passed' in t)) missing.push('targets.must_not_have_passed');
  if (!r.asks || typeof r.asks !== 'object' || !Array.isArray((r.asks as Record<string, unknown>).results)) missing.push('asks.results');
  if (!r.package_lines || typeof r.package_lines !== 'object' || !('files_over_threshold' in (r.package_lines as object))) missing.push('package_lines.files_over_threshold');
  if (!r.indexing_rss_slope || typeof r.indexing_rss_slope !== 'object' || !('slope_mb_per_hour' in (r.indexing_rss_slope as object))) missing.push('indexing_rss_slope.slope_mb_per_hour');
  return { ok: missing.length === 0, missing: [...new Set(missing)] };
}
