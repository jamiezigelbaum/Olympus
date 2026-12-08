/**
 * CLI entry point for generating the deterministic made-up proving-ground archive.
 * Usage: bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> [--scale small|full]
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SeededRng } from '../m0/lib/rng.ts';
import { writePracticeAsks } from './asks.ts';
import { writeConnectorFixtures } from './connector-fixtures.ts';
import { writeV1DataRoot } from './v1-writer.ts';
import { buildCanaries, type ArchiveScale } from './world.ts';

function parseArgs(argv: readonly string[]): { seed: number; outDir: string; scale: ArchiveScale; embedModelId?: string } {
  let seed: number | undefined;
  let outDir: string | undefined;
  let scale: ArchiveScale = 'small';
  let embedModelId: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--seed') seed = Number(argv[++i]);
    else if (arg === '--out') outDir = argv[++i];
    else if (arg === '--scale') {
      const v = argv[++i];
      if (v !== 'small' && v !== 'full') throw new Error(`invalid_scale:${v}`);
      scale = v;
    } else if (arg === '--embed-model-id') embedModelId = argv[++i];
  }
  if (seed === undefined || !Number.isInteger(seed) || !outDir) {
    throw new Error('Usage: bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> [--scale small|full]');
  }
  return { seed, outDir: resolve(outDir), scale, embedModelId };
}

export function generateArchive(opts: { seed: number; outDir: string; scale: ArchiveScale; embedModelId?: string }): void {
  const rng = new SeededRng(opts.seed);
  rmSync(opts.outDir, { recursive: true, force: true });
  mkdirSync(opts.outDir, { recursive: true });
  const canaries = buildCanaries(rng);
  const v1Root = join(opts.outDir, 'v1-data');
  const summary = writeV1DataRoot({ v1Root, rng, scale: opts.scale, canaries, embedModelId: opts.embedModelId });
  writeConnectorFixtures(opts.outDir);
  const asks = writePracticeAsks(opts.outDir, canaries);
  writeFileSync(join(opts.outDir, 'canaries.json'), JSON.stringify({ seed: opts.seed, scale: opts.scale, canaries }, null, 2) + '\n');
  console.log(JSON.stringify({ seed: opts.seed, scale: opts.scale, outDir: opts.outDir, totalItems: summary.totalItems, asks: asks.length, canaries: canaries.length, perSource: summary.perSource }));
}

if (import.meta.main) {
  generateArchive(parseArgs(process.argv.slice(2)));
}
