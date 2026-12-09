import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LIMITS, type OpenStore, type Store } from '@olympus/memory-core';
import { buildCanaries, type ArchiveScale } from '../../../proving-ground/archive/world.ts';
import { SeededRng } from '../../../proving-ground/archive/util.ts';
import { fixtureAudio, writeReaderArchive } from './archive-with-audio.ts';
import { createV1Reader, type MigratedSourceBatch } from '../src/read/index.ts';
import * as entry from '../src/index.ts';

export type ParityRow = {
  source: string;
  v1Id: string;
  v2Id: string | null;
  v1Level: number;
  v2Level: number | null;
  codes: readonly string[];
};

export type MigrationResult = {
  exitCode: number;
  writes: number;
  codes: readonly string[];
  counts: {
    transcripts: number;
    ocr: number;
    rejudge: number;
    carriedVectors: number;
    owedVectors: number;
    vectorEpochs: Readonly<Record<string, number>>;
    originalsCopied: number;
    originalsMissing: number;
    originalsSkippedSecret: number;
  };
};

export function paths(dir: string, root = join(dir, 'v1')) {
  const dataDir = join(dir, 'data');
  const workDir = join(dir, 'work');
  const backupDir = join(dir, 'backups');
  for (const path of [dataDir, workDir, backupDir])
    mkdirSync(path, { mode: 0o700, recursive: true });
  return { root, dataDir, workDir, backupDir };
}

type Paths = ReturnType<typeof paths>;
export type ReaderFactory = typeof createV1Reader;
export type StoreCall = (method: keyof Store, args: readonly unknown[]) => void | Promise<void>;

// Proposed exported entry. All overrides are boundary observations, resolved paths, or
// environmental facts. The default reader and every Store call still execute for real.
export type MigrationOptions = Paths & {
  limits: typeof DEFAULT_LIMITS;
  verifyOnly?: boolean;
  modelsFile?: string;
  shippedModelsFile?: string;
  openStore?: OpenStore;
  createReader?: ReaderFactory;
  freeBytes?: (path: string) => number;
  onV1Open?: (path: string) => void;
  onParityRow?: (row: ParityRow) => void;
};
type Migrate = (options: MigrationOptions) => Promise<MigrationResult>;

export function migrationDoor(): Migrate {
  const run = (entry as { migrateV1?: Migrate }).migrateV1;
  assert.equal(typeof run, 'function', 'L14 must export migrateV1 through the package entry');
  return run!;
}

// The v1 identity pinned by the L14 brief, used only to populate legacy fixture rows.
export const v1VectorModel = ['embeddinggemma-2', 'litert', '24d962e'].join('-');

export async function archive(root: string, scale: ArchiveScale = 'small') {
  const rng = new SeededRng(42);
  return writeReaderArchive(
    join(root, '..'),
    { v1Root: root, rng, canaries: buildCanaries(rng), scale, embedModelId: v1VectorModel },
    fixtureAudio,
  );
}

export function oracle(p: Paths) {
  return createV1Reader({
    limits: DEFAULT_LIMITS,
    v1Roots: [p.root],
    workDir: p.workDir,
    v2DataDir: p.dataDir,
    ownerConfigDir: null,
    homeDir: null,
    whatsappStateDir: null,
  }).readDataRoot(p.root, { carryVectors: true });
}

export async function realStore(): Promise<OpenStore> {
  // @ts-ignore L1's factory is declared by the package exports but absent on this head.
  const module = (await import('@olympus/memory-core/store')) as { openStore: OpenStore };
  return module.openStore;
}

export function watchStore(
  before: StoreCall,
  after?: (method: keyof Store, args: readonly unknown[], result: unknown) => void | Promise<void>,
): OpenStore {
  return async (dir, deps) => {
    const store = await (await realStore())(dir, deps);
    return new Proxy(store, {
      get(target, key: keyof Store) {
        const method = target[key];
        return async (...args: unknown[]) => {
          await before(key, args);
          const result: unknown = await Reflect.apply(method, target, args);
          await after?.(key, args, result);
          return result;
        };
      },
    });
  };
}

export function digest(bytes: Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function fileHashes(root: string) {
  const files: Record<string, string> = {};
  function visit(dir: string, prefix: string) {
    for (const node of readdirSync(dir, { withFileTypes: true })) {
      const key = prefix + node.name;
      const path = join(dir, node.name);
      if (node.isDirectory()) visit(path, key + '/');
      else if (node.isFile()) files[key] = digest(readFileSync(path));
    }
  }
  visit(root, '');
  return files;
}

export async function migrate(p: Paths, options: Partial<MigrationOptions> = {}) {
  return migrationDoor()({ ...p, limits: DEFAULT_LIMITS, ...options });
}

export async function successful(p: Paths, options: Partial<MigrationOptions> = {}) {
  const result = await migrate(p, options);
  assert.equal(result.exitCode, 0, JSON.stringify(result.codes));
  return result;
}

export function mapBatches(
  map: (batch: MigratedSourceBatch) => MigratedSourceBatch,
): typeof createV1Reader {
  return (deps) => {
    const reader = createV1Reader(deps);
    return {
      ...reader,
      readDataRoot(root, options) {
        const snapshot = reader.readDataRoot(root, options);
        return {
          ...snapshot,
          *pages() {
            for (const page of snapshot.pages()) yield 'batch' in page ? map(page) : page;
          },
          *batches() {
            for (const page of snapshot.batches()) yield map(page);
          },
        };
      },
    };
  };
}
