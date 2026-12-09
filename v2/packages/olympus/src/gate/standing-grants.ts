// Disk-backed standing grants for scheduled jobs (`job_id` + `instructions_hash`) (M0 test 3, Wall 1).

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { ScheduledJobContext } from '@olympus/memory-core';

export const STANDING_JOB_GRANTS_FILENAME = 'standing-job-grants.json';

const OWNER_ONLY_FILE_MODE = 0o600; // number-ok: POSIX owner-only file mode (rw-------)

export interface StandingJobGrantStore {
  grant(jobId: string, instructionsHash: string): void;
  revoke(jobId: string): void;
  isGranted(jobId: string, instructionsHash: string): boolean;
  list(): readonly ScheduledJobContext[];
}

interface PersistedGrantsFile {
  readonly version: 1;
  readonly grants: readonly {
    readonly job_id: string;
    readonly instructions_hash: string;
    readonly granted_at?: number;
  }[];
}

function loadGrantsFromDisk(filePath: string): Map<string, string> {
  const grants = new Map<string, string>();
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === 'ENOENT') {
      return grants;
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return grants;
  }
  if (parsed === null || typeof parsed !== 'object') {
    return grants;
  }
  const entries = (parsed as { readonly grants?: unknown }).grants;
  if (!Array.isArray(entries)) {
    return grants;
  }
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    const item = entry as { readonly job_id?: unknown; readonly instructions_hash?: unknown };
    if (
      typeof item.job_id === 'string' &&
      item.job_id.trim().length > 0 &&
      typeof item.instructions_hash === 'string' &&
      item.instructions_hash.trim().length > 0
    ) {
      grants.set(item.job_id, item.instructions_hash);
    }
  }
  return grants;
}

function saveGrantsAtomically(
  filePath: string,
  grants: ReadonlyMap<string, string>,
  nowMs: number,
): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const payload: PersistedGrantsFile = {
    version: 1,
    grants: Array.from(grants.entries()).map(([job_id, instructions_hash]) => ({
      job_id,
      instructions_hash,
      granted_at: nowMs,
    })),
  };
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: OWNER_ONLY_FILE_MODE,
  });
  renameSync(tmpPath, filePath);
}

/**
 * Standing scheduled-job grants (`job_id` + `instructions_hash`).
 * Persisted atomically to `<dataDir>/standing-job-grants.json` when `dataDir` is provided.
 */
export function createStandingJobGrantStore(
  dataDir?: string,
  nowMs: () => number = Date.now,
): StandingJobGrantStore {
  if (dataDir !== undefined && !isAbsolute(dataDir)) {
    throw new Error(`dataDir must be an absolute path: ${dataDir}`);
  }
  const filePath = dataDir ? join(dataDir, STANDING_JOB_GRANTS_FILENAME) : null;
  const grants = filePath ? loadGrantsFromDisk(filePath) : new Map<string, string>();

  return {
    grant(jobId, instructionsHash) {
      if (jobId.trim().length === 0 || instructionsHash.trim().length === 0) {
        return;
      }
      grants.set(jobId, instructionsHash);
      if (filePath) {
        saveGrantsAtomically(filePath, grants, nowMs());
      }
    },
    revoke(jobId) {
      if (!grants.delete(jobId)) {
        return;
      }
      if (filePath) {
        saveGrantsAtomically(filePath, grants, nowMs());
      }
    },
    isGranted(jobId, instructionsHash) {
      const expected = grants.get(jobId);
      return expected !== undefined && expected === instructionsHash;
    },
    list() {
      return Array.from(grants.entries()).map(([job_id, instructions_hash]) => ({
        job_id,
        instructions_hash,
      }));
    },
  };
}
