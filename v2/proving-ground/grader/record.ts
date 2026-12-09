/**
 * Wall 1, Wall 4 & Wall 5 (Milestone record):
 * - Target minimums loaded from protected `targets.json` via the single loader.
 * - SHA-256 checksums computed and verified on disk for both protected files
 *   and every target evidence file.
 * - One verdict function (`validateMilestoneRecord`) decides fail (1) /
 *   incomplete (2) / pass (0); nothing else writes the word pass.
 * - Duplicate RSS `samples` field removed from `RssSlopeReport` (stored once on P13).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { StatusResponse } from '../../packages/olympus/src/engine/api-types.ts';
import { sameNumber } from './compare.ts';
import type {
  AskGradeResult,
  CheckStatus,
  StatusCounts,
  TimingSummary,
  TimingTargetId,
} from './grade.ts';
import type { ProxyAuditResult } from './proxy.ts';
import {
  checkSchema,
  loadDocument,
  parseDocumentBytes,
  readBytesFile,
  readTextFile,
  validateRecordDoc,
  type RunInputs,
  type SealedRunInputs,
} from './schema.ts';

export type RecordValidationStatus = 'pass' | 'incomplete' | 'fail';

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
  readonly producer?: string;
  readonly source_file: string;
}
export interface TargetEvidenceRow {
  id: string;
  status: 'pass' | 'fail';
  source_file: string;
  sha256: string;
  sample_count: number;
  duration_sec?: number;
}
export interface TargetEvidenceDoc {
  targets: TargetEvidenceRow[];
}
export interface TargetRow {
  id: string;
  name: string;
  measured: number | null;
  unit: string;
  sample_count: number;
  distinct_call_count?: number;
  unanswered_count?: number;
  load: string;
  measurement_point: string;
  status?: 'pass' | 'fail';
  source_file?: string;
  sha256?: string;
  duration_sec?: number;
  evidence_origin?: 'grader' | 'handed in';
  producer?: string;
}
export interface RssSample {
  ts_ms: number;
  rss_mb: number;
}
export interface RssSlopeReport {
  duration_sec: number;
  slope_mb_per_hour: number | null;
  start_rss_mb: number | null;
  end_rss_mb: number | null;
}
export interface MilestoneRecord {
  verdict?: RecordValidationStatus;
  run_id?: string;
  evidence_origin?: 'grader' | 'handed in';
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

const GRADER_DIR = dirname(new URL(import.meta.url).pathname);
const TARGETS_PATH = join(GRADER_DIR, 'targets.json');
const TARGETS_BYTES = readBytesFile(TARGETS_PATH);
export const MILESTONE_TARGETS: readonly TargetSpec[] = parseDocumentBytes<TargetSpec[]>(
  TARGETS_BYTES,
  'targetsTable',
);
export const DEFAULT_INPUT_SEED: ReadonlyArray<readonly [string, Buffer]> = [
  [TARGETS_PATH, TARGETS_BYTES],
];

const round = (v: number, d = 4): number => Math.round(v * 10 ** d) / 10 ** d; // number-ok: base 10 precision
const percentile = (vals: readonly number[], p: number): number | null => {
  if (!vals.length) return null;
  const s = [...vals].sort((a, b) => a - b);
  return round(s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!, 4); // number-ok: pct
};
const sha256Bytes = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function readBytesOpt(filePath: string): Buffer | null {
  try {
    return readBytesFile(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function readBytesForValidation(filePath: string, inputs?: SealedRunInputs): Buffer | null {
  if (inputs) return inputs.has(filePath) ? inputs.readBytes(filePath) : null;
  return readBytesOpt(filePath);
}

export function readCommitSha(repoRoot: string): string {
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

export function countStatuses(list: readonly CheckStatus[]): StatusCounts {
  const c: StatusCounts = { pass: 0, fail: 0, not_graded: 0 };
  for (const s of list) c[s]++;
  return c;
}

export function loadP10Result(
  filePath: string,
  inputs?: RunInputs | SealedRunInputs,
): P10TestResult {
  const doc = inputs
    ? inputs.loadDocument<P10TestResult>(filePath, 'p10')
    : loadDocument<P10TestResult>(filePath, 'p10');
  if (!Number.isFinite(Date.parse(doc.run_at))) throw new Error('p10_result_invalid_run_at');
  return doc;
}

const MEASURED_PACKAGES: ReadonlyArray<readonly [string, string]> = [
  ['v2/packages/memory-core', 'v2/packages/memory-core/src'],
  ['v2/packages/olympus', 'v2/packages/olympus/src'],
  ['v2/packages/models', 'v2/packages/models/src'],
  ['v2/packages/extract', 'v2/packages/extract/src'],
  ['v2/packages/lifecycle', 'v2/packages/lifecycle/src'],
  ['v2/packages/dashboard', 'v2/packages/dashboard/src'],
  ['v2/packages/relay-bridge', 'v2/packages/relay-bridge/src'],
  ['v2/tools/migrate-v1', 'v2/tools/migrate-v1/src'],
  ['v2/proving-ground', 'v2/proving-ground'],
];

function safeDirNoLinks(root: string, rel: string): string | null {
  let cur = root;
  for (const part of rel.split('/').filter(Boolean)) {
    if (part === '.' || part === '..') return null;
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
  return cur;
}

function walkTs(dir: string, out: string[] = []): string[] {
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (ent.isSymbolicLink() || ent.name === 'node_modules') continue;
    const f = join(dir, ent.name);
    if (ent.isDirectory()) walkTs(f, out);
    else if (ent.isFile() && ent.name.endsWith('.ts')) out.push(f);
  }
  return out;
}

const MEASURED_PACKAGE_SET = new Set(MEASURED_PACKAGES.map(([pkg]) => pkg));

export function assertKnownCeilings(ceilings: Readonly<Record<string, number>>): void {
  for (const pkg of Object.keys(ceilings).sort()) {
    if (!MEASURED_PACKAGE_SET.has(pkg)) throw new Error(`unknown_ceiling_package:${pkg}`);
  }
}

export function measurePackageLines(
  repoRoot: string,
  ceilings: Record<string, number>,
  threshold: number,
  inputs?: RunInputs | SealedRunInputs,
): MilestoneRecord['package_lines'] {
  assertKnownCeilings(ceilings);
  const packages: Record<string, { lines: number; ceiling: number | null }> = {};
  const over: Array<{ path: string; lines: number }> = [];
  for (const [pkg, scanRel] of MEASURED_PACKAGES) {
    const pkgDir = safeDirNoLinks(repoRoot, pkg);
    if (!pkgDir) continue;
    const scan = safeDirNoLinks(repoRoot, scanRel);
    let sum = 0;
    for (const f of scan ? walkTs(scan) : []) {
      const lines = (inputs ? inputs.readText(f) : readTextFile(f)).split('\n').length;
      sum += lines;
      if (lines > threshold) over.push({ path: relative(repoRoot, f), lines });
    }
    packages[pkg] = { lines: sum, ceiling: ceilings[pkg] ?? null };
  }
  return { packages, files_over_threshold: over, threshold_lines: threshold };
}

export function countNamedLimits(
  repoRoot: string,
  inputs?: RunInputs | SealedRunInputs,
): number | null {
  const p = join(repoRoot, 'v2', 'packages', 'memory-core', 'src', 'limits.ts');
  const bytes = inputs ? inputs.readBytes(p) : readBytesOpt(p);
  return bytes ? (bytes.toString('utf8').match(/^\s*[A-Z][A-Z0-9_]+\s*:/gm) ?? []).length : null;
}

export function computeRssSlope(samples: readonly RssSample[]): RssSlopeReport {
  if (!samples.length) {
    return { duration_sec: 0, slope_mb_per_hour: null, start_rss_mb: null, end_rss_mb: null };
  }
  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  const durSec = round((last.ts_ms - first.ts_ms) / 1000, 3); // number-ok: ms->sec
  if (samples.length < 2 || last.ts_ms <= first.ts_ms) {
    return {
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
    duration_sec: durSec,
    slope_mb_per_hour: den > 0 ? round(num / den, 4) : null, // number-ok: precision
    start_rss_mb: first.rss_mb,
    end_rss_mb: last.rss_mb,
  };
}

export function hashProtectedFiles(
  repoRoot: string,
  listPath?: string,
  inputs?: RunInputs | SealedRunInputs,
): Record<string, string | null> {
  if (!listPath) return {};
  const listBytes = inputs ? inputs.readBytes(listPath) : readBytesOpt(listPath);
  if (!listBytes) return {};
  const out: Record<string, string | null> = {};
  for (const raw of listBytes.toString('utf8').split('\n')) {
    const rel = raw.trim();
    if (!rel || rel.startsWith('#')) continue;
    const full = join(repoRoot, rel);
    const bytes = inputs ? inputs.readBytes(full) : readBytesOpt(full);
    out[rel] = bytes ? sha256Bytes(bytes) : null;
  }
  return out;
}

type VerifiedExternalReceipt =
  | {
      kind: 'rss';
      samples: RssSample[];
      status: 'pass' | 'fail';
      source_file: string;
      sha256: string;
      duration_sec?: number;
    }
  | {
      kind: 'numeric';
      samples: number[];
      status: 'pass' | 'fail';
      source_file: string;
      sha256: string;
      duration_sec?: number;
    };

function loadVerifiedExternalReceipt(
  spec: TargetSpec,
  ev: TargetEvidenceRow | undefined,
  opts: {
    repoRoot: string;
    runId: string;
    commitSha: string;
    inputs?: RunInputs | SealedRunInputs;
  },
): VerifiedExternalReceipt | null {
  if (!ev || !spec.producer || spec.source_file.startsWith('grader:')) return null;
  const full = isAbsolute(ev.source_file) ? ev.source_file : join(opts.repoRoot, ev.source_file);
  const bytes = opts.inputs ? opts.inputs.readBytes(full) : readBytesOpt(full);
  if (!bytes || sha256Bytes(bytes) !== ev.sha256.toLowerCase()) return null;
  try {
    if (spec.id === 'P13') {
      const doc = parseDocumentBytes<{
        target_id: string;
        run_id: string;
        commit_sha: string;
        producer: string;
        samples: RssSample[];
      }>(bytes, 'externalRssReceipt');
      if (
        doc.target_id !== spec.id ||
        doc.run_id !== opts.runId ||
        doc.commit_sha !== opts.commitSha ||
        doc.producer !== spec.producer
      ) {
        return null;
      }
      return {
        kind: 'rss',
        samples: doc.samples,
        status: ev.status,
        source_file: ev.source_file,
        sha256: ev.sha256,
        duration_sec: ev.duration_sec,
      };
    }
    const doc = parseDocumentBytes<{
      target_id: string;
      run_id: string;
      commit_sha: string;
      producer: string;
      samples: number[];
    }>(bytes, 'externalNumericReceipt');
    if (
      doc.target_id !== spec.id ||
      doc.run_id !== opts.runId ||
      doc.commit_sha !== opts.commitSha ||
      doc.producer !== spec.producer ||
      !doc.samples.every((n) => Number.isFinite(n))
    ) {
      return null;
    }
    return {
      kind: 'numeric',
      samples: doc.samples,
      status: ev.status,
      source_file: ev.source_file,
      sha256: ev.sha256,
      duration_sec: ev.duration_sec,
    };
  } catch {
    return null;
  }
}

export function buildMilestoneRecord(inp: {
  repoRoot: string;
  runId?: string;
  commitSha?: string;
  askResults: AskGradeResult[];
  timingByTarget?: Readonly<Partial<Record<TimingTargetId, TimingSummary>>>;
  status: StatusResponse;
  proxyAudit: ProxyAuditResult | null;
  p10Result: P10TestResult | null;
  p10ResultPath?: string;
  rssSamples: RssSample[];
  targetEvidence?: readonly TargetEvidenceRow[];
  protectedFilesList?: string;
  ceilings: Record<string, number>;
  longFileLines: number;
  loadLabel: string;
  measurementPoint: string;
  inputs?: RunInputs | SealedRunInputs;
  packageLines?: MilestoneRecord['package_lines'];
  namedLimitsCount?: number | null;
  protectedFileChecksums?: Record<string, string | null>;
}): MilestoneRecord {
  const sha = inp.commitSha ?? readCommitSha(inp.repoRoot);
  const kept = inp.askResults.filter((r) => r.status === 'kept');
  const open = inp.askResults.filter((r) => r.status === 'open');
  const byVerb = (t: string) =>
    inp.askResults
      .filter((r) => r.expected_first_tool === t && r.evidence === 'pass')
      .map((r) => r.elapsed_ms);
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
  const vMap: Record<TimingTargetId, number[]> = {
    P1: byVerb('olympus_list'),
    P2: byVerb('olympus_read'),
    P3: byVerb('olympus_search'),
    P4: byVerb('olympus_answer'),
  };
  const evById = new Map((inp.targetEvidence ?? []).map((row) => [row.id, row]));
  let rssSlope = inp.runId ? computeRssSlope([]) : computeRssSlope(inp.rssSamples);
  let usedHandedIn = false;

  const targets: TargetRow[] = MILESTONE_TARGETS.map((spec) => {
    const base = {
      id: spec.id,
      name: spec.name,
      unit: spec.unit,
      load: inp.loadLabel,
      measurement_point: inp.measurementPoint,
    };
    if (spec.id === 'P1' || spec.id === 'P2' || spec.id === 'P3' || spec.id === 'P4') {
      const timed = inp.timingByTarget?.[spec.id];
      const samples = timed ? timed.samples : vMap[spec.id];
      const measured = percentile(samples, 95); // number-ok: p95
      const count = samples.length;
      return {
        ...base,
        measured,
        sample_count: count,
        ...(timed
          ? {
              distinct_call_count: timed.distinct_call_count,
              unanswered_count: timed.unanswered_count,
              evidence_origin: 'grader' as const,
            }
          : {}),
        ...(measured !== null && count >= spec.min_samples ? { status: 'pass' as const } : {}),
        source_file: spec.source_file,
      };
    }
    if (spec.id === 'P20') {
      const count = browseGraded.length;
      return {
        ...base,
        measured: p20,
        sample_count: count,
        ...(p20 !== null && count >= spec.min_samples ? { status: 'pass' as const } : {}),
        ...(inp.runId ? { evidence_origin: 'grader' as const } : {}),
        source_file: spec.source_file,
      };
    }
    if (inp.runId !== undefined) {
      const vr = loadVerifiedExternalReceipt(spec, evById.get(spec.id), {
        repoRoot: inp.repoRoot,
        runId: inp.runId,
        commitSha: sha,
        inputs: inp.inputs,
      });
      if (!vr) {
        return {
          ...base,
          measured: null,
          sample_count: 0,
          source_file: spec.source_file,
          ...(spec.producer ? { producer: spec.producer } : {}),
        };
      }
      usedHandedIn = true;
      let measured: number | null;
      const count = vr.samples.length;
      if (vr.kind === 'rss') {
        rssSlope = computeRssSlope(vr.samples);
        if (vr.duration_sec !== undefined) {
          rssSlope.duration_sec = Math.min(rssSlope.duration_sec, vr.duration_sec);
        }
        measured = count ? round(Math.max(...vr.samples.map((s) => s.rss_mb)), 2) : null;
      } else {
        measured = count ? percentile(vr.samples, 95) : null; // number-ok: p95
      }
      const status =
        vr.status === 'fail' ? ('fail' as const) : count > 0 ? ('pass' as const) : undefined;
      return {
        ...base,
        measured,
        sample_count: count,
        ...(status ? { status } : {}),
        source_file: vr.source_file,
        sha256: vr.sha256,
        evidence_origin: 'handed in' as const,
        ...(spec.producer ? { producer: spec.producer } : {}),
        ...(spec.id !== 'P13' && vr.duration_sec !== undefined
          ? { duration_sec: vr.duration_sec }
          : {}),
      };
    }
    const rssPeak = inp.rssSamples.length ? Math.max(...inp.rssSamples.map((s) => s.rss_mb)) : null;
    return {
      ...base,
      measured: spec.id === 'P13' && rssPeak !== null ? round(rssPeak, 2) : null,
      sample_count: spec.id === 'P13' ? inp.rssSamples.length : 0,
      source_file: spec.source_file,
      ...(spec.producer ? { producer: spec.producer } : {}),
    };
  });

  const keptEv = countStatuses(kept.map((r) => r.evidence));
  const keptAns = countStatuses(kept.map((r) => r.answer));
  const p18Status: CheckStatus =
    !kept.length || keptEv.fail > 0 || keptAns.fail > 0
      ? 'fail'
      : keptEv.pass === kept.length && keptAns.pass === kept.length
        ? 'pass'
        : 'not_graded';
  const p9Status: CheckStatus =
    inp.proxyAudit === null
      ? 'not_graded'
      : inp.proxyAudit.has_violation
        ? 'fail'
        : inp.proxyAudit.ok
          ? 'pass'
          : 'not_graded';

  return {
    ...(inp.runId ? { run_id: inp.runId } : {}),
    ...(usedHandedIn ? { evidence_origin: 'handed in' as const } : {}),
    commit_sha: sha,
    generated_at: new Date().toISOString(),
    must_hold: [
      {
        id: 'P9',
        promise: 'Privacy rule and canary isolation',
        status: p9Status,
        how_checked: inp.proxyAudit
          ? 'in-memory recording proxy vs canaries.json and /v1/status limits'
          : 'missing_proxy_audit',
        detail: inp.proxyAudit
          ? `requests=${inp.proxyAudit.requests_checked} secret=${inp.proxyAudit.secret_leaks.length} forbidden=${inp.proxyAudit.forbidden_secure_leaks.length} blocked=${inp.proxyAudit.blocked_requests} no_turn=${inp.proxyAudit.no_turn_requests} unparseable=${inp.proxyAudit.unparseable_requests} missing_turns=${inp.proxyAudit.missing_model_turns.length}`
          : 'no proxy audit',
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
    package_lines:
      inp.packageLines ??
      measurePackageLines(inp.repoRoot, inp.ceilings, inp.longFileLines, inp.inputs),
    named_limits_count:
      inp.namedLimitsCount !== undefined
        ? inp.namedLimitsCount
        : countNamedLimits(inp.repoRoot, inp.inputs),
    indexing_rss_slope: rssSlope,
    protected_file_checksums:
      inp.protectedFileChecksums ??
      hashProtectedFiles(inp.repoRoot, inp.protectedFilesList, inp.inputs),
  };
}

export interface RecordVerdict {
  ok: boolean;
  status: RecordValidationStatus;
  exitCode: 0 | 1 | 2;
  errors: string[];
  incomplete: string[];
}

export function validateMilestoneRecord(
  raw: unknown,
  opts: { repoRoot?: string; inputs?: SealedRunInputs } = {},
): RecordVerdict {
  const schemaErrs = checkSchema(validateRecordDoc, raw);
  if (schemaErrs.length) {
    return { ok: false, status: 'fail', exitCode: 1, errors: schemaErrs, incomplete: [] };
  }
  const rec = raw as MilestoneRecord;
  const err: string[] = [];
  const incomplete: string[] = [];

  if (!Number.isFinite(Date.parse(rec.generated_at))) err.push('generated_at');
  const mhById = new Map(rec.must_hold.map((m) => [m.id, m]));
  for (const id of ['P9', 'P10', 'P18']) {
    const row = mhById.get(id);
    if (!row) {
      err.push(`must_hold.missing_${id}`);
      continue;
    }
    if (row.status === 'fail') err.push(`must_hold.failed:${id}`);
    else if (id === 'P18') {
      if (rec.asks.kept_total === 0 || rec.asks.kept_evidence.pass < rec.asks.kept_total) {
        incomplete.push('must_hold.incomplete:P18');
      }
    } else if (row.status !== 'pass') {
      incomplete.push(`must_hold.incomplete:${id}`);
    }
  }

  const a = rec.asks;
  if (!sameNumber(a.results.length, a.total) || !sameNumber(a.total, a.kept_total + a.open_total)) {
    err.push('asks.totals');
  }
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
  for (const row of rec.targets) {
    if (row.measured === null && !sameNumber(0, row.sample_count)) {
      err.push(`targets.${row.id}.unmeasured_samples`);
    }
  }
  for (const spec of MILESTONE_TARGETS) {
    const row = byId.get(spec.id);
    if (!row) {
      incomplete.push(`targets.missing:${spec.id}`);
      continue;
    }
    if (row.status === 'fail') {
      err.push(`targets.failed:${spec.id}`);
    } else if (row.status !== 'pass') {
      incomplete.push(`targets.unverified_status:${spec.id}`);
    }
    const isGraderTarget = !spec.producer && spec.source_file.startsWith('grader:');
    if (isGraderTarget && row.source_file === spec.source_file && !row.sha256) {
      // Measured directly by the grader in this run; no external receipt file.
    } else if (!row.source_file || !row.sha256) {
      incomplete.push(`targets.missing_evidence:${spec.id}`);
    } else {
      const full = isAbsolute(row.source_file)
        ? row.source_file
        : opts.repoRoot
          ? join(opts.repoRoot, row.source_file)
          : row.source_file;
      const bytes = readBytesForValidation(full, opts.inputs);
      if (!bytes) incomplete.push(`targets.file_missing:${spec.id}`);
      else if (sha256Bytes(bytes) !== row.sha256.toLowerCase()) {
        incomplete.push(`targets.checksum_mismatch:${spec.id}`);
      }
    }
    if (row.measured === null) incomplete.push(`targets.unmeasured:${spec.id}`);
    if (row.sample_count < spec.min_samples) {
      incomplete.push(`targets.below_min_samples:${spec.id}`);
    }
    if (spec.min_window_sec !== undefined) {
      const dur = spec.id === 'P13' ? rec.indexing_rss_slope.duration_sec : (row.duration_sec ?? 0);
      if (dur < spec.min_window_sec) incomplete.push(`targets.below_min_window:${spec.id}`);
    }
  }

  if (opts.repoRoot) {
    for (const [rel, expected] of Object.entries(rec.protected_file_checksums)) {
      const bytes = readBytesForValidation(join(opts.repoRoot, rel), opts.inputs);
      if (!expected || !bytes || sha256Bytes(bytes) !== expected.toLowerCase()) {
        err.push(`protected_file_checksum_mismatch:${rel}`);
      }
    }
  } else {
    incomplete.push('protected_file_checksums.unverified_no_repo_root');
  }

  if (err.length) {
    return { ok: false, status: 'fail', exitCode: 1, errors: [...new Set(err)], incomplete };
  }
  if (incomplete.length) {
    return { ok: true, status: 'incomplete', exitCode: 2, errors: [], incomplete };
  }
  return { ok: true, status: 'pass', exitCode: 0, errors: [], incomplete: [] };
}
