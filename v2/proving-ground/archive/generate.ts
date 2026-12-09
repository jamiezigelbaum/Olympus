/**
 * CLI entry point for the deterministic made-up proving-ground archive.
 * Usage: bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> [--scale small|full]
 * Never deletes existing files; refuses an existing non-empty --out directory.
 */
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { writePracticeAsks } from './asks.ts';
import { writeConnectorFixtures } from './connector-fixtures.ts';
import { SeededRng } from './util.ts';
import { writeV1DataRoot } from './v1-writer.ts';
import { buildCanaries, type ArchiveScale } from './world.ts';

function prepareCleanOutDir(outDir: string): void {
  if (existsSync(outDir)) {
    if (!statSync(outDir).isDirectory()) {
      throw new Error(`archive_out_not_directory:${outDir}`);
    }
    if (readdirSync(outDir).length > 0) {
      throw new Error(`archive_out_not_empty:${outDir}`);
    }
    return;
  }
  mkdirSync(outDir, { recursive: true });
}

export function generateArchive(opts: {
  seed: number;
  outDir: string;
  scale: ArchiveScale;
  embedModelId?: string;
}): void {
  prepareCleanOutDir(opts.outDir);
  const rng = new SeededRng(opts.seed);
  const canaries = buildCanaries(rng);
  const summary = writeV1DataRoot({
    v1Root: join(opts.outDir, 'v1-data'),
    rng,
    scale: opts.scale,
    canaries,
    embedModelId: opts.embedModelId,
  });
  writeConnectorFixtures(opts.outDir, summary.xSummary);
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
  const scale = (f.get('--scale') ?? 'small') as ArchiveScale;
  if (!Number.isInteger(seed) || !outDir || (scale !== 'small' && scale !== 'full')) {
    throw new Error(
      'Usage: bun v2/proving-ground/archive/generate.ts ' +
        '--seed <n> --out <dir> [--scale small|full]',
    );
  }
  generateArchive({
    seed,
    outDir: resolve(outDir),
    scale,
    embedModelId: f.get('--embed-model-id'),
  });
}
