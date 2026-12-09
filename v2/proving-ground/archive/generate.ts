/**
 * CLI entry point for the deterministic made-up proving-ground archive.
 * Usage: bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> --speech-program <abs-path> [--scale small|full]
 * Creates --out atomically and fails if it already exists; never deletes caller files.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { openOwnedDir } from '../../packages/memory-core/src/owned-dir.ts';
import { writePracticeAsks } from './asks.ts';
import { writeConnectorFixtures } from './connector-fixtures.ts';
import { SeededRng } from './util.ts';
import { writeV1DataRoot } from './v1-writer.ts';
import { buildCanaries, type ArchiveScale } from './world.ts';

function prepareNewOutDir(outDir: string): void {
  mkdirSync(dirname(outDir), { recursive: true });
  try {
    mkdirSync(outDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`archive_out_exists:${outDir}`);
    }
    throw err;
  }
}

export function generateArchive(opts: {
  seed: number;
  outDir: string;
  scale: ArchiveScale;
  speechProgram: string;
  embedModelId?: string;
}): void {
  if (!opts.speechProgram || !isAbsolute(opts.speechProgram)) {
    throw new Error(`speech_program_not_absolute:${opts.speechProgram}`);
  }
  if (!existsSync(opts.speechProgram)) {
    throw new Error(`no_tts_binary_for_speech_wav:program=${opts.speechProgram}`);
  }
  prepareNewOutDir(opts.outDir);
  openOwnedDir({
    parent: opts.outDir,
    name: '.olympus-archive-work',
    owner: '@olympus/proving-ground',
  });
  const rng = new SeededRng(opts.seed);
  const canaries = buildCanaries(rng);
  const summary = writeV1DataRoot({
    v1Root: join(opts.outDir, 'v1-data'),
    rng,
    scale: opts.scale,
    canaries,
    speechProgram: opts.speechProgram,
    workDir: opts.outDir,
    embedModelId: opts.embedModelId,
  });
  writeConnectorFixtures(opts.outDir, summary.xSummary, opts.speechProgram, opts.outDir);
  const asks = writePracticeAsks(
    opts.outDir,
    canaries,
    summary.xSummary,
    summary.chatSummary,
    summary.emailSummary,
  );
  const canariesJson = { seed: opts.seed, scale: opts.scale, canaries };
  writeFileSync(join(opts.outDir, 'canaries.json'), JSON.stringify(canariesJson, null, 2) + '\n');
  const manifestJson = {
    seed: opts.seed,
    scale: opts.scale,
    totalItems: summary.totalItems,
    perSource: summary.perSource,
    perSourceLevels: summary.perSourceLevels,
    item_texts: summary.itemTexts,
  };
  writeFileSync(join(opts.outDir, 'manifest.json'), JSON.stringify(manifestJson, null, 2) + '\n');
  console.log(
    JSON.stringify({
      seed: opts.seed,
      scale: opts.scale,
      outDir: opts.outDir,
      totalItems: summary.totalItems,
      asks: asks.length,
      canaries: canaries.length,
      perSource: summary.perSource,
    }),
  );
}

if (import.meta.main) {
  const f = new Map<string, string>();
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i]!.startsWith('--')) {
      f.set(process.argv[i]!, process.argv[++i] ?? '');
    }
  }
  const seed = Number(f.get('--seed'));
  const outDir = f.get('--out');
  const speechProgram = f.get('--speech-program');
  const scale = (f.get('--scale') ?? 'small') as ArchiveScale;
  if (!Number.isInteger(seed) || !outDir || (scale !== 'small' && scale !== 'full')) {
    throw new Error(
      'Usage: bun v2/proving-ground/archive/generate.ts ' +
        '--seed <n> --out <dir> --speech-program <abs-path> [--scale small|full]',
    );
  }
  if (!speechProgram || !isAbsolute(speechProgram)) {
    throw new Error(`speech_program_not_absolute:${speechProgram ?? ''}`);
  }
  generateArchive({
    seed,
    outDir: resolve(outDir),
    scale,
    speechProgram,
    embedModelId: f.get('--embed-model-id'),
  });
}
