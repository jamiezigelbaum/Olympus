import type { Limits, OpenStore } from '@olympus/memory-core';
import type { createV1Reader } from '../read/index.ts';

export type ParityRow = {
  readonly source: string;
  readonly v1Id: string;
  readonly v2Id: string | null;
  readonly v1Level: number;
  readonly v2Level: number | null;
  readonly codes: readonly string[];
};

export type MigrationCounts = {
  transcripts: number;
  ocr: number;
  rejudge: number;
  carriedVectors: number;
  owedVectors: number;
  vectorEpochs: Record<string, number>;
  originalsCopied: number;
  originalsMissing: number;
  originalsSkippedSecret: number;
  originalsFailed: number;
};

export type MigrationResult = {
  readonly exitCode: number;
  readonly writes: number;
  readonly codes: readonly string[];
  readonly counts: Readonly<Omit<MigrationCounts, 'vectorEpochs'>> & {
    readonly vectorEpochs: Readonly<Record<string, number>>;
  };
  /** Migrated remote sources that still need OAuth/bridge sign-in to resume live syncing. */
  readonly sources_needing_sign_in?: readonly string[];
};

export type MigrationOptions = {
  readonly root: string;
  readonly dataDir: string;
  readonly workDir: string;
  readonly backupDir: string;
  readonly limits: Limits;
  readonly verifyOnly?: boolean;
  readonly v1Sources?: readonly string[];
  readonly modelsFile?: string;
  readonly shippedModelsFile?: string;
  readonly ownerConfigDir?: string | null;
  readonly homeDir?: string | null;
  readonly whatsappStateDir?: string | null;
  readonly openStore?: OpenStore;
  readonly createReader?: typeof createV1Reader;
  readonly freeBytes?: (path: string) => number;
  readonly onV1Open?: (path: string) => void;
  readonly onParityRow?: (row: ParityRow) => void;
};

export interface V1SignInMigrationRequest {
  readonly v1Root: string;
  readonly dataDir: string;
  readonly accountId: string;
  readonly source: string;
}

export interface V1SignInMigrationOutcome {
  readonly status: 'copied' | 'not_present' | 'skipped';
}

/** Cutover seam (Milestone 3): migrates v1 sign-ins/sessions; unused in M1. */
export interface V1SignInMigrator {
  migrateSignIn(request: V1SignInMigrationRequest): Promise<V1SignInMigrationOutcome>;
}

export function emptyMigrationCounts(): MigrationCounts {
  return {
    transcripts: 0,
    ocr: 0,
    rejudge: 0,
    carriedVectors: 0,
    owedVectors: 0,
    vectorEpochs: {},
    originalsCopied: 0,
    originalsMissing: 0,
    originalsSkippedSecret: 0,
    originalsFailed: 0,
  };
}
