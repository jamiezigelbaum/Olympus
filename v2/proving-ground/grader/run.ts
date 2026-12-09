/**
 * Wall 5 & Step 7 (One program, one door, read-before-write):
 * Usage: bun v2/proving-ground/grader/run.ts <run-file.json>
 * - Takes exactly one validated run-file argument; rejects all CLI flags.
 * - Reads every input whole through `RunInputs` and seals them before any write.
 * - Creates one fresh `output_dir` (non-recursive) and fixed `proxy.log` / `record.json`
 *   handles after sealing.
 * - Starts the integrated private/secure model proxies before contacting the engine.
 * - Decides the milestone verdict via `validateMilestoneRecord` alone (exit 0/1/2).
 */
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createFreshOutputDir } from '../archive/util.ts';
import type { ArchiveScale, CanaryEntry } from '../archive/world.ts';
import { EngineClient, limitsFromStatus } from './engine-client.ts';
import {
  gradeAsks,
  loadAsks,
  loadTranscript,
  runTimingPass,
  type TimingSeed,
  type TimingTargetId,
} from './grade.ts';
import { startRunProxies, type ModelsFileDoc } from './proxy.ts';
import {
  assertKnownCeilings,
  buildMilestoneRecord,
  countNamedLimits,
  DEFAULT_INPUT_SEED,
  hashProtectedFiles,
  loadP10Result,
  measurePackageLines,
  MILESTONE_TARGETS,
  readCommitSha,
  validateMilestoneRecord,
  type MilestoneRecord,
  type P10TestResult,
  type RssSample,
  type TargetEvidenceDoc,
  type TargetEvidenceRow,
} from './record.ts';
import { createGraderFile, RunInputs, type SealedRunInputs } from './schema.ts';

export interface RunConfig {
  run_id: string;
  engine_url: string;
  token_file: string;
  secure_token_file?: string;
  archive_dir: string;
  output_dir: string;
  models_file: string;
  transcript_file: string;
  rss_log: string;
  ceilings_file: string;
  p10_result: string;
  target_evidence: string;
  poll_max_attempts?: number;
  poll_interval_ms?: number;
}

export interface ArchiveManifest {
  seed: number;
  scale: ArchiveScale;
  totalItems: number;
  perSource: Record<string, number>;
  perSourceLevels: Record<string, { low: number; mid: number; secret: number; tombstoned: number }>;
  item_texts: Record<string, string>;
}

export interface CanariesDoc {
  seed: number;
  scale: ArchiveScale;
  canaries: CanaryEntry[];
}

interface SealedRunBundle {
  readonly inputs: SealedRunInputs;
  readonly config: RunConfig;
  readonly outputDir: string;
  readonly tokenFile: string;
  readonly secureTokenFile?: string;
  readonly asks: ReturnType<typeof loadAsks>;
  readonly manifest: ArchiveManifest;
  readonly canaries: CanaryEntry[];
  readonly models: ModelsFileDoc;
  readonly transcript: ReturnType<typeof loadTranscript>;
  readonly rssSamples: RssSample[];
  readonly ceilings: Record<string, number>;
  readonly p10Path: string;
  readonly p10Result: P10TestResult;
  readonly targetEvidence: TargetEvidenceRow[];
  readonly repoRoot: string;
  readonly commitSha: string;
  readonly packageLines: MilestoneRecord['package_lines'];
  readonly namedLimitsCount: number | null;
  readonly protectedFileChecksums: Record<string, string | null>;
}

const GRADER_DIR = dirname(new URL(import.meta.url).pathname);
const LONG_FILE_THRESHOLD = 400; // number-ok: plan §4.3 file warning threshold

function readAndSealRunInputs(runFilePath: string): SealedRunBundle {
  const inputs = new RunInputs(DEFAULT_INPUT_SEED);
  const config = inputs.loadDocument<RunConfig>(runFilePath, 'runConfig');
  const archiveDir = resolve(config.archive_dir);
  const asks = loadAsks(
    inputs.loadDocument<unknown>(join(archiveDir, 'asks.practice.json'), 'asks'),
  );
  const manifest = inputs.loadDocument<ArchiveManifest>(
    join(archiveDir, 'manifest.json'),
    'manifest',
  );
  const canariesDoc = inputs.loadDocument<CanariesDoc>(
    join(archiveDir, 'canaries.json'),
    'canaries',
  );
  const tokenFile = resolve(config.token_file);
  inputs.readText(tokenFile);
  const secureTokenFile = config.secure_token_file ? resolve(config.secure_token_file) : undefined;
  if (secureTokenFile) inputs.readText(secureTokenFile);
  const models = inputs.loadDocument<ModelsFileDoc>(resolve(config.models_file), 'models');
  const transcript = loadTranscript(
    inputs.loadDocument<unknown>(resolve(config.transcript_file), 'transcript'),
  );
  const rssSamples = inputs.loadDocument<RssSample[]>(resolve(config.rss_log), 'rssLog');
  const ceilings = inputs.loadDocument<Record<string, number>>(
    resolve(config.ceilings_file),
    'ceilings',
  );
  assertKnownCeilings(ceilings);
  const p10Path = resolve(config.p10_result);
  const p10Result = loadP10Result(p10Path, inputs);
  const evidencePath = resolve(config.target_evidence);
  const targetEvidence = inputs.loadDocument<TargetEvidenceDoc>(
    evidencePath,
    'targetEvidence',
  ).targets;
  const repoRoot = resolve(GRADER_DIR, '../../..');
  for (const ev of targetEvidence) {
    const full = isAbsolute(ev.source_file) ? ev.source_file : join(repoRoot, ev.source_file);
    inputs.readBytes(full);
  }
  const protectedFilesList = join(GRADER_DIR, 'protected-files.txt');
  const protectedFileChecksums = hashProtectedFiles(repoRoot, protectedFilesList, inputs);
  const packageLines = measurePackageLines(repoRoot, ceilings, LONG_FILE_THRESHOLD, inputs);
  const namedLimitsCount = countNamedLimits(repoRoot, inputs);
  const commitSha = readCommitSha(repoRoot);
  return {
    inputs: inputs.seal(),
    config,
    outputDir: resolve(config.output_dir),
    tokenFile,
    secureTokenFile,
    asks,
    manifest,
    canaries: canariesDoc.canaries,
    models,
    transcript,
    rssSamples,
    ceilings,
    p10Path,
    p10Result,
    targetEvidence,
    repoRoot,
    commitSha,
    packageLines,
    namedLimitsCount,
    protectedFileChecksums,
  };
}

function openRunOutputs(run: SealedRunBundle) {
  const dir = createFreshOutputDir(run.outputDir, 'grader_output_dir');
  const proxyLog = createGraderFile(join(dir, 'proxy.log'));
  try {
    const recordOut = createGraderFile(join(dir, 'record.json'));
    return { proxyLog, recordOut };
  } catch (err) {
    proxyLog.close();
    throw err;
  }
}

export async function runGraderCli(argv: readonly string[]): Promise<0 | 1 | 2> {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith('-')) {
    throw new Error('Usage: bun run.ts <run-file.json>');
  }
  const run = readAndSealRunInputs(resolve(argv[0]));
  const { proxyLog, recordOut } = openRunOutputs(run);

  let proxy: Awaited<ReturnType<typeof startRunProxies>>;
  let wroteRecord = false;
  try {
    proxy = await startRunProxies({
      log: proxyLog,
      models: run.models,
      canaries: run.canaries,
    });
  } catch (err) {
    recordOut.write('null\n');
    recordOut.close();
    throw err;
  }
  try {
    const client = new EngineClient({
      baseUrl: run.config.engine_url,
      tokenFile: run.tokenFile,
      secureTokenFile: run.secureTokenFile,
      pollMaxAttempts: run.config.poll_max_attempts,
      pollIntervalMs: run.config.poll_interval_ms,
      inputs: run.inputs,
    });
    await client.health();
    const { data: status } = await client.status();
    proxy.setLimits(limitsFromStatus(status));
    const timingSeeds: TimingSeed[] = [];
    const initialSamples: Partial<Record<TimingTargetId, number[]>> = {};
    const askResults = await gradeAsks(client, run.asks, {
      itemTexts: run.manifest.item_texts,
      transcript: run.transcript,
      onTurn: (turn) => proxy.setTurn(turn),
      onTimingSeed: (seed, elapsedMs) => {
        timingSeeds.push(seed);
        (initialSamples[seed.targetId] ??= []).push(elapsedMs);
      },
    });
    const expectedModelTurns = run.asks.flatMap((a) => [
      ...(a.expected_first_tool === 'olympus_answer' ? [a.id] : []),
      ...(a.follow_up?.expected_first_tool === 'olympus_answer' ? [`${a.id}:followup`] : []),
    ]);
    const minByTarget = Object.fromEntries(MILESTONE_TARGETS.map((s) => [s.id, s.min_samples]));
    const timingByTarget = await runTimingPass(client, timingSeeds, initialSamples, minByTarget, {
      onTurn: (turn) => proxy.setTurn(turn),
      onModelTurn: (turnId) => expectedModelTurns.push(turnId),
    });
    const proxyAudit = proxy.audit(expectedModelTurns);
    const record = buildMilestoneRecord({
      repoRoot: run.repoRoot,
      runId: run.config.run_id,
      commitSha: run.commitSha,
      askResults,
      timingByTarget,
      status,
      proxyAudit,
      p10Result: run.p10Result,
      p10ResultPath: run.p10Path,
      rssSamples: run.rssSamples,
      targetEvidence: run.targetEvidence,
      ceilings: run.ceilings,
      longFileLines: LONG_FILE_THRESHOLD,
      loadLabel: run.manifest.scale,
      measurementPoint: 'engine_api',
      inputs: run.inputs,
      packageLines: run.packageLines,
      namedLimitsCount: run.namedLimitsCount,
      protectedFileChecksums: run.protectedFileChecksums,
    });
    const decision = validateMilestoneRecord(record, {
      repoRoot: run.repoRoot,
      inputs: run.inputs,
    });
    record.verdict = decision.status;
    recordOut.write(JSON.stringify(record, null, 2) + '\n');
    wroteRecord = true;
    return decision.exitCode;
  } catch (err) {
    if (!wroteRecord) recordOut.write('null\n');
    throw err;
  } finally {
    recordOut.close();
    await proxy.close();
  }
}

if (import.meta.main) {
  runGraderCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      console.error(e);
      process.exit(2);
    });
}
