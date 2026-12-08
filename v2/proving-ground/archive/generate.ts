/**
 * CLI entry point for the deterministic made-up proving-ground archive.
 * Usage: bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> [--scale small|full]
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SeededRng } from '../m0/lib/rng.ts';
import { writePracticeAsks } from './asks.ts';
import { writeConnectorFixtures } from './connector-fixtures.ts';
import { writeV1DataRoot } from './v1-writer.ts';
import { buildCanaries, type ArchiveScale } from './world.ts';

export function generateArchive(opts: { seed: number; outDir: string; scale: ArchiveScale; embedModelId?: string }): void {
  const rng = new SeededRng(opts.seed);
  rmSync(opts.outDir, { recursive: true, force: true }); mkdirSync(opts.outDir, { recursive: true });
  const canaries = buildCanaries(rng);
  const summary = writeV1DataRoot({ v1Root: join(opts.outDir, 'v1-data'), rng, scale: opts.scale, canaries, embedModelId: opts.embedModelId });
  writeConnectorFixtures(opts.outDir, summary.xSummary);
  const asks = writePracticeAsks(opts.outDir, canaries, summary.xSummary, summary.chatSummary, summary.emailSummary);
  writeFileSync(join(opts.outDir, 'canaries.json'), JSON.stringify({ seed: opts.seed, scale: opts.scale, canaries }, null, 2) + '\n');
  writeFileSync(join(opts.outDir, 'manifest.json'), JSON.stringify({ seed: opts.seed, scale: opts.scale, totalItems: summary.totalItems, perSource: summary.perSource, perSourceLevels: summary.perSourceLevels }, null, 2) + '\n');
  console.log(JSON.stringify({ seed: opts.seed, scale: opts.scale, outDir: opts.outDir, totalItems: summary.totalItems, asks: asks.length, canaries: canaries.length, perSource: summary.perSource }));
}

if (import.meta.main) {
  const f = new Map<string, string>(); for (let i = 2; i < process.argv.length; i++) if (process.argv[i]!.startsWith('--')) f.set(process.argv[i]!, process.argv[++i] ?? '');
  const seed = Number(f.get('--seed')); const outDir = f.get('--out'); const scale = (f.get('--scale') ?? 'small') as ArchiveScale;
  if (!Number.isInteger(seed) || !outDir || (scale !== 'small' && scale !== 'full')) throw new Error('Usage: bun v2/proving-ground/archive/generate.ts --seed <n> --out <dir> [--scale small|full]');
  generateArchive({ seed, outDir: resolve(outDir), scale, embedModelId: f.get('--embed-model-id') });
}
