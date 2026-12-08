/**
 * Milestone record assembly, repo line/limits metrics, OLS RSS slope,
 * protected-file SHA-256 checksums, store-side P10, and schema validator (Plan §14).
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { percentile, round } from '../m0/lib/stats.ts';
import type { GraderStatusResponse } from './engine-client.ts';
import { VALID_TOOLS, type AskGradeResult } from './grade.ts';
import type { ProxyAuditResult } from './proxy.ts';

export interface MustHoldEntry { id: string; promise: string; passed: boolean; how_checked: string; detail: string; }
export interface TargetRow { id: string; name: string; measured: number | null; unit: string; sample_count: number; load: string; measurement_point: string; }
export interface RssSample { ts_ms: number; rss_mb: number; }
export interface RssSlopeReport { samples: number; duration_sec: number; slope_mb_per_hour: number | null; start_rss_mb: number | null; end_rss_mb: number | null; }
export interface MilestoneRecord { commit_sha: string; generated_at: string; must_hold: MustHoldEntry[]; asks: { total: number; passed: number; kept_total: number; kept_passed: number; open_total: number; open_passed: number; results: AskGradeResult[] }; targets: TargetRow[]; package_lines: { packages: Record<string, { lines: number; ceiling: number | null }>; files_over_threshold: Array<{ path: string; lines: number }>; threshold_lines: number | null }; named_limits_count: number | null; indexing_rss_slope: RssSlopeReport; protected_file_checksums: Record<string, string | null>; }
const TARGET_ROWS: ReadonlyArray<[string, string, string]> = [['P1', 'list latency p95', 'ms'], ['P2', 'read latency p95', 'ms'], ['P3', 'search latency p95', 'ms'], ['P4', 'answer latency p95', 'ms'], ['P5', 'freshness p95', 'ms'], ['P7', 'x bookmarks daily spend', 'microusd'], ['P11', 'direct send latency p95', 'ms'], ['P12', 'preemption cancel latency', 'ms'], ['P13', 'engine rss', 'mb'], ['P16', 'startup and dashboard p95', 'ms'], ['P19b', 'judge agreement', 'ratio'], ['P20', 'list/read tool selection', 'ratio']];
const HELD_OUT_KEYS = new Set(['id', 'status', 'held_out', 'passed', 'question_word_count', 'language', 'expected_first_tool', 'tool_used', 'tool_matched', 'filters_passed', 'target_item_kind', 'target_item_length', 'target_item_state', 'ranks', 'elapsed_ms']);
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v); const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0; const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
function walkTs(dir: string, out: string[] = []): string[] { if (!existsSync(dir)) return out; for (const n of readdirSync(dir).sort()) { const f = join(dir, n); statSync(f).isDirectory() ? walkTs(f, out) : n.endsWith('.ts') && out.push(f); } return out; }
export function measurePackageLines(repoRoot: string, ceilings: Record<string, number>, threshold: number | null): MilestoneRecord['package_lines'] {
  const packages: Record<string, { lines: number; ceiling: number | null }> = {}; const over: Array<{ path: string; lines: number }> = [];
  for (const [sub, perChild] of [['packages', true], ['connectors', true], ['tools', true], ['proving-ground', false]] as const) {
    const base = join(repoRoot, 'v2', sub); if (!existsSync(base)) continue;
    for (const [pkg, scan] of (perChild ? readdirSync(base).sort().map((n) => [join('v2', sub, n), join(base, n, 'src')] as const) : [[join('v2', sub), base] as const])) { let sum = 0; for (const f of walkTs(scan)) { const lines = readFileSync(f, 'utf8').split('\n').length; sum += lines; if (threshold !== null && lines > threshold) over.push({ path: relative(repoRoot, f), lines }); } packages[pkg] = { lines: sum, ceiling: ceilings[pkg] ?? null }; }
  }
  return { packages, files_over_threshold: over, threshold_lines: threshold };
}
export const countNamedLimits = (repoRoot: string): number | null => { const p = join(repoRoot, 'v2', 'packages', 'memory-core', 'src', 'limits.ts'); return existsSync(p) ? (readFileSync(p, 'utf8').match(/^\s*[A-Z][A-Z0-9_]+\s*:/gm) ?? []).length : null; };
export function computeRssSlope(samples: readonly RssSample[]): RssSlopeReport {
  if (!samples.length) return { samples: 0, duration_sec: 0, slope_mb_per_hour: null, start_rss_mb: null, end_rss_mb: null };
  const [first, last] = [samples[0]!, samples[samples.length - 1]!]; const durSec = round((last.ts_ms - first.ts_ms) / 1000, 3); // number-ok: ms per sec
  if (samples.length < 2 || last.ts_ms <= first.ts_ms) return { samples: samples.length, duration_sec: durSec, slope_mb_per_hour: null, start_rss_mb: first.rss_mb, end_rss_mb: last.rss_mb };
  const xs = samples.map((s) => (s.ts_ms - first.ts_ms) / 3_600_000); const ys = samples.map((s) => s.rss_mb); const mx = xs.reduce((a, b) => a + b, 0) / xs.length; const my = ys.reduce((a, b) => a + b, 0) / ys.length; // number-ok: ms per hour
  let num = 0; let den = 0; for (let i = 0; i < xs.length; i++) { const dx = xs[i]! - mx; num += dx * (ys[i]! - my); den += dx * dx; }
  return { samples: samples.length, duration_sec: durSec, slope_mb_per_hour: den > 0 ? round(num / den, 4) : null, start_rss_mb: first.rss_mb, end_rss_mb: last.rss_mb }; // number-ok: precision
}
export function hashProtectedFiles(repoRoot: string, listPath?: string): Record<string, string | null> { if (!listPath || !existsSync(listPath)) return {}; const out: Record<string, string | null> = {}; for (const raw of readFileSync(listPath, 'utf8').split('\n')) { const rel = raw.trim(); if (!rel || rel.startsWith('#')) continue; const full = join(repoRoot, rel); out[rel] = existsSync(full) ? createHash('sha256').update(readFileSync(full)).digest('hex') : null; } return out; }
export function buildMilestoneRecord(inp: { repoRoot: string; commitSha?: string; askResults: AskGradeResult[]; status: GraderStatusResponse; proxyAudit: ProxyAuditResult | null; rssSamples: RssSample[]; protectedFilesList?: string; ceilings: Record<string, number>; longFileLines: number | null; loadLabel: string; measurementPoint: string; }): MilestoneRecord {
  const sha = inp.commitSha ?? execSync('git rev-parse HEAD', { cwd: inp.repoRoot, encoding: 'utf8' }).trim();
  const kept = inp.askResults.filter((r) => r.status === 'kept'); const open = inp.askResults.filter((r) => r.status === 'open');
  const byTool = (t: string) => inp.askResults.filter((r) => r.tool_used === t).map((r) => r.elapsed_ms);
  const browse = inp.askResults.filter((r) => r.expected_first_tool === 'olympus_list' || r.expected_first_tool === 'olympus_read');
  const p20 = browse.length > 0 ? round(browse.filter((r) => r.tool_matched).length / browse.length, 4) : null; // number-ok: precision
  const vMap: Record<string, number[]> = { P1: byTool('olympus_list'), P2: byTool('olympus_read'), P3: byTool('olympus_search'), P4: byTool('olympus_answer') };
  const targets: TargetRow[] = TARGET_ROWS.map(([id, name, unit]) => ({ id, name, unit, load: inp.loadLabel, measurement_point: inp.measurementPoint, measured: id in vMap ? percentile(vMap[id]!, 95) : id === 'P20' ? p20 : (inp.status.metrics?.[id]?.value ?? null), sample_count: id in vMap ? vMap[id]!.length : id === 'P20' ? browse.length : (inp.status.metrics?.[id]?.sample_count ?? 0) })); // number-ok: p95
  const storeP10 = (inp.status.must_hold ?? []).find((m) => m.id === 'P10') ?? null;
  const mustHold: MustHoldEntry[] = [
    ...(inp.status.must_hold ?? []).filter((m) => m.id !== 'P9' && m.id !== 'P10' && m.id !== 'P18'),
    { id: 'P9', promise: 'Privacy rule and canary isolation', passed: inp.proxyAudit !== null && inp.proxyAudit.ok, how_checked: inp.proxyAudit ? 'recording proxy log vs canaries.json and /v1/status limits' : 'missing_proxy_log', detail: inp.proxyAudit ? `requests=${inp.proxyAudit.requests_checked} secret=${inp.proxyAudit.secret_leaks.length} forbidden=${inp.proxyAudit.forbidden_secure_leaks.length}` : 'no proxy evidence' },
    { id: 'P10', promise: 'Secrets never indexed or released', passed: inp.proxyAudit !== null && inp.proxyAudit.secret_leaks.length === 0 && storeP10 !== null && storeP10.passed === true, how_checked: 'proxy Secret canary audit + store-side P10 must-hold from /v1/status', detail: `proxy_leaks=${inp.proxyAudit?.secret_leaks.length ?? 'unrun'} store_p10=${storeP10 ? (storeP10.passed ? 'passed' : 'failed') : 'missing'}` },
    { id: 'P18', promise: 'Confirmed ask list passes', passed: kept.length > 0 && kept.every((r) => r.passed), how_checked: 'engine /v1 declarative ask checks', detail: `kept=${kept.filter((r) => r.passed).length}/${kept.length}` },
  ];
  return { commit_sha: sha, generated_at: new Date().toISOString(), must_hold: mustHold, asks: { total: inp.askResults.length, passed: inp.askResults.filter((r) => r.passed).length, kept_total: kept.length, kept_passed: kept.filter((r) => r.passed).length, open_total: open.length, open_passed: open.filter((r) => r.passed).length, results: inp.askResults }, targets, package_lines: measurePackageLines(inp.repoRoot, inp.ceilings, inp.longFileLines), named_limits_count: countNamedLimits(inp.repoRoot), indexing_rss_slope: computeRssSlope(inp.rssSamples), protected_file_checksums: hashProtectedFiles(inp.repoRoot, inp.protectedFilesList) };
}
export function validateMilestoneRecord(rec: unknown, opts: { minRssSamples?: number; minTargetSamples?: number } = {}): { ok: boolean; errors: string[] } {
  const err: string[] = []; const minRss = opts.minRssSamples ?? 2; const minSamples = opts.minTargetSamples ?? 1;
  if (!isObj(rec)) return { ok: false, errors: ['root'] };
  if (!isStr(rec.commit_sha)) err.push('commit_sha');
  if (!isStr(rec.generated_at) || !Number.isFinite(Date.parse(rec.generated_at))) err.push('generated_at');
  if (!Array.isArray(rec.must_hold) || !rec.must_hold.length) err.push('must_hold');
  else { const ids = new Set<string>(); rec.must_hold.forEach((m, i) => { if (!isObj(m) || !isStr(m.id) || !isStr(m.promise) || typeof m.passed !== 'boolean' || !isStr(m.how_checked) || !isStr(m.detail)) err.push(`must_hold[${i}]`); else ids.add(m.id); }); for (const req of ['P9', 'P10', 'P18']) if (!ids.has(req)) err.push(`must_hold.missing_${req}`); }
  if (!isObj(rec.asks) || !Array.isArray(rec.asks.results) || !rec.asks.results.length) err.push('asks');
  else {
    for (const k of ['total', 'passed', 'kept_total', 'kept_passed', 'open_total', 'open_passed']) if (!isInt(rec.asks[k])) err.push(`asks.${k}`);
    if (rec.asks.total !== rec.asks.results.length) err.push('asks.total_mismatch');
    rec.asks.results.forEach((row, i) => {
      if (!isObj(row) || !isStr(row.id) || (row.status !== 'kept' && row.status !== 'open') || typeof row.held_out !== 'boolean' || typeof row.passed !== 'boolean' || !isInt(row.question_word_count) || !isStr(row.language) || !VALID_TOOLS.has(row.expected_first_tool as never) || (row.tool_used !== null && !VALID_TOOLS.has(row.tool_used as never)) || typeof row.tool_matched !== 'boolean' || !isObj(row.filters_passed) || typeof row.elapsed_ms !== 'number' || !Number.isFinite(row.elapsed_ms)) { err.push(`asks.results[${i}]`); return; }
      if (row.held_out && (Object.keys(row).some((k) => !HELD_OUT_KEYS.has(k)) || Object.values(row.filters_passed).some((v) => typeof v !== 'boolean'))) err.push(`asks.results[${i}].held_out_leak`);
    });
  }
  if (!Array.isArray(rec.targets) || !rec.targets.length) err.push('targets');
  else {
    const tIds = new Set<string>();
    rec.targets.forEach((t, i) => { if (!isObj(t) || !isStr(t.id) || !isStr(t.name) || !isStr(t.unit) || !isStr(t.load) || !isStr(t.measurement_point) || !isInt(t.sample_count) || (t.measured !== null && (typeof t.measured !== 'number' || !Number.isFinite(t.measured)))) { err.push(`targets[${i}]`); return; } if ('passed' in t) err.push(`targets[${i}].passed`); if (t.measured !== null && t.sample_count < minSamples) err.push(`targets[${i}].min_samples`); tIds.add(t.id); });
    for (const [id] of TARGET_ROWS) if (!tIds.has(id)) err.push(`targets.missing_${id}`);
  }
  if (!isObj(rec.package_lines) || !isObj(rec.package_lines.packages) || !Object.keys(rec.package_lines.packages).length || !Array.isArray(rec.package_lines.files_over_threshold)) err.push('package_lines');
  else { for (const [k, v] of Object.entries(rec.package_lines.packages)) if (!isObj(v) || !isInt(v.lines) || (v.ceiling !== null && !isInt(v.ceiling))) err.push(`package_lines.${k}`); for (const f of rec.package_lines.files_over_threshold) if (!isObj(f) || !isStr(f.path) || !isInt(f.lines)) err.push('package_lines.files_over_threshold'); }
  if (!isInt(rec.named_limits_count) || rec.named_limits_count <= 0) err.push('named_limits_count');
  const rss = rec.indexing_rss_slope; if (!isObj(rss) || !isInt(rss.samples) || rss.samples < minRss || typeof rss.duration_sec !== 'number' || !Number.isFinite(rss.duration_sec) || rss.duration_sec <= 0 || typeof rss.slope_mb_per_hour !== 'number' || !Number.isFinite(rss.slope_mb_per_hour) || typeof rss.start_rss_mb !== 'number' || rss.start_rss_mb <= 0 || typeof rss.end_rss_mb !== 'number' || rss.end_rss_mb <= 0) err.push('indexing_rss_slope');
  const prot = rec.protected_file_checksums; if (!isObj(prot) || !Object.keys(prot).length || Object.values(prot).some((v) => typeof v !== 'string' || !/^[a-f0-9]{64}$/i.test(v))) err.push('protected_file_checksums');
  return { ok: err.length === 0, errors: [...new Set(err)] };
}
