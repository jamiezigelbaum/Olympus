/**
 * Wall 5 (One program, one door, nothing optional):
 * Usage: bun v2/proving-ground/grader/run.ts <run-file.json>
 * - Takes exactly one validated run-file argument; rejects all CLI flags.
 * - Loads every document through `schema.ts`'s single loader.
 * - Starts the integrated private/secure model proxies before contacting the engine.
 * - Decides the milestone verdict via `validateMilestoneRecord` alone (exit 0/1/2).
 */
import { dirname, join, resolve } from 'node:path';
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
  DEFAULT_INPUT_SEED,
  loadP10Result,
  MILESTONE_TARGETS,
  validateMilestoneRecord,
  type RssSample,
  type TargetEvidenceDoc,
} from './record.ts';
import { createGraderFile, RunInputs } from './schema.ts';

export interface RunConfig {
  run_id: string;
  engine_url: string;
  token_file: string;
  secure_token_file?: string;
  archive_dir: string;
  output_file: string;
  models_file: string;
  proxy_log: string;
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

const GRADER_DIR = dirname(new URL(import.meta.url).pathname);
const LONG_FILE_THRESHOLD = 400; // number-ok: plan §4.3 file warning threshold

function openRunOutputs(config: RunConfig, evidencePath: string) {
  const proxyLogPath = resolve(config.proxy_log);
  const outputFilePath = resolve(config.output_file);
  if (proxyLogPath === outputFilePath) throw new Error(`grader_output_collides:${outputFilePath}`);
  if (proxyLogPath === evidencePath)
    throw new Error(`grader_output_collides_with_input:${proxyLogPath}`);
  if (outputFilePath === evidencePath)
    throw new Error(`grader_output_collides_with_input:${outputFilePath}`);
  const proxyLog = createGraderFile(proxyLogPath);
  try {
    const recordOut = createGraderFile(outputFilePath);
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
  const inputs = new RunInputs(DEFAULT_INPUT_SEED);
  const config = inputs.loadDocument<RunConfig>(resolve(argv[0]), 'runConfig');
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
  const targetEvidence =
    inputs.loadDocumentOptional<TargetEvidenceDoc>(evidencePath, 'targetEvidence')?.targets ?? [];
  const repoRoot = resolve(GRADER_DIR, '../../..');
  const protectedFilesList = join(GRADER_DIR, 'protected-files.txt');
  const { proxyLog, recordOut } = openRunOutputs(config, evidencePath);

  let proxy: Awaited<ReturnType<typeof startRunProxies>>;
  let wroteRecord = false;
  try {
    proxy = await startRunProxies({
      log: proxyLog,
      models,
      canaries: canariesDoc.canaries,
    });
  } catch (err) {
    recordOut.write('null\n');
    recordOut.close();
    throw err;
  }
  try {
    const client = new EngineClient({
      baseUrl: config.engine_url,
      tokenFile: resolve(config.token_file),
      secureTokenFile: config.secure_token_file ? resolve(config.secure_token_file) : undefined,
      pollMaxAttempts: config.poll_max_attempts,
      pollIntervalMs: config.poll_interval_ms,
      inputs,
    });
    await client.health();
    const { data: status } = await client.status();
    proxy.setLimits(limitsFromStatus(status));
    const timingSeeds: TimingSeed[] = [];
    const initialSamples: Partial<Record<TimingTargetId, number[]>> = {};
    const askResults = await gradeAsks(client, asks, {
      itemTexts: manifest.item_texts,
      transcript,
      onTurn: (turn) => proxy.setTurn(turn),
      onTimingSeed: (seed, elapsedMs) => {
        timingSeeds.push(seed);
        (initialSamples[seed.targetId] ??= []).push(elapsedMs);
      },
    });
    const expectedModelTurns = asks.flatMap((a) => [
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
      repoRoot,
      runId: config.run_id,
      askResults,
      timingByTarget,
      status,
      proxyAudit,
      p10Result,
      p10ResultPath: p10Path,
      rssSamples,
      targetEvidence,
      protectedFilesList,
      ceilings,
      longFileLines: LONG_FILE_THRESHOLD,
      loadLabel: manifest.scale,
      measurementPoint: 'engine_api',
      inputs,
    });
    const decision = validateMilestoneRecord(record, { repoRoot, inputs });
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
