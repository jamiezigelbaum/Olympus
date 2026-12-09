/**
 * Wall 5 (One program, one door, nothing optional):
 * Usage: bun v2/proving-ground/grader/run.ts <run-file.json>
 * - Takes exactly one validated run-file argument; rejects all CLI flags.
 * - Loads every document through `schema.ts`'s single loader.
 * - Starts the integrated private/secure model proxies before contacting the engine.
 * - Decides the milestone verdict via `validateMilestoneRecord` alone (exit 0/1/2).
 */
import { existsSync, writeFileSync } from 'node:fs';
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
  loadP10Result,
  MILESTONE_TARGETS,
  validateMilestoneRecord,
  type RssSample,
  type TargetEvidenceDoc,
} from './record.ts';
import { loadDocument } from './schema.ts';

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

export async function runGraderCli(argv: readonly string[]): Promise<0 | 1 | 2> {
  if (argv.length !== 1 || !argv[0] || argv[0].startsWith('-')) {
    throw new Error('Usage: bun run.ts <run-file.json>');
  }
  const config = loadDocument<RunConfig>(resolve(argv[0]), 'runConfig');
  const archiveDir = resolve(config.archive_dir);
  const asks = loadAsks(loadDocument<unknown>(join(archiveDir, 'asks.practice.json'), 'asks'));
  const manifest = loadDocument<ArchiveManifest>(join(archiveDir, 'manifest.json'), 'manifest');
  const canariesDoc = loadDocument<CanariesDoc>(join(archiveDir, 'canaries.json'), 'canaries');
  const models = loadDocument<ModelsFileDoc>(resolve(config.models_file), 'models');
  const transcript = loadTranscript(
    loadDocument<unknown>(resolve(config.transcript_file), 'transcript'),
  );
  const rssSamples = loadDocument<RssSample[]>(resolve(config.rss_log), 'rssLog');
  const ceilings = loadDocument<Record<string, number>>(resolve(config.ceilings_file), 'ceilings');
  assertKnownCeilings(ceilings);
  const p10Path = resolve(config.p10_result);
  const p10Result = loadP10Result(p10Path);
  const evidencePath = resolve(config.target_evidence);
  const targetEvidence = existsSync(evidencePath)
    ? loadDocument<TargetEvidenceDoc>(evidencePath, 'targetEvidence').targets
    : [];

  const proxy = await startRunProxies({
    logFile: resolve(config.proxy_log),
    models,
    canaries: canariesDoc.canaries,
  });
  try {
    const client = new EngineClient({
      baseUrl: config.engine_url,
      tokenFile: resolve(config.token_file),
      secureTokenFile: config.secure_token_file ? resolve(config.secure_token_file) : undefined,
      pollMaxAttempts: config.poll_max_attempts,
      pollIntervalMs: config.poll_interval_ms,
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
    const repoRoot = resolve(GRADER_DIR, '../../..');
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
      protectedFilesList: join(GRADER_DIR, 'protected-files.txt'),
      ceilings,
      longFileLines: LONG_FILE_THRESHOLD,
      loadLabel: manifest.scale,
      measurementPoint: 'engine_api',
    });
    const decision = validateMilestoneRecord(record, { repoRoot });
    record.verdict = decision.status;
    writeFileSync(resolve(config.output_file), JSON.stringify(record, null, 2) + '\n', 'utf8');
    return decision.exitCode;
  } finally {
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
