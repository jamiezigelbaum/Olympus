// Disk-backed standing grants for scheduled jobs (`job_id` + `instructions_hash`) (M0 test 3, Wall 1).

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { ScheduledJobContext } from '@olympus/memory-core';
import { nonRegularGateFileError, openRegularFileSync } from '../delivery/index.ts';

export const STANDING_JOB_GRANTS_FILENAME = 'standing-job-grants.json';
const OWNER_ONLY_FILE_MODE = 0o600; // number-ok: POSIX owner-only file mode (rw-------)

export type StandingJobGrantStore = ReturnType<typeof createStandingJobGrantStore>;

const nonEmptyStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function loadGrants(filePath: string): Map<string, string> {
  const grants = new Map<string, string>();
  const opened = openRegularFileSync(filePath, constants.O_RDONLY, true);
  if (!opened) return grants;
  let raw: string;
  try {
    raw = readFileSync(opened.fd, 'utf8');
  } finally {
    closeSync(opened.fd);
  }
  try {
    const entries = (JSON.parse(raw) as { readonly grants?: unknown } | null)?.grants;
    if (!Array.isArray(entries)) return grants;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const { job_id, instructions_hash } = entry as Record<string, unknown>;
      if (nonEmptyStr(job_id) && nonEmptyStr(instructions_hash)) {
        grants.set(job_id, instructions_hash);
      }
    }
  } catch {
    return grants;
  }
  return grants;
}

export function createStandingJobGrantStore(dataDir?: string, nowMs: () => number = Date.now) {
  if (dataDir !== undefined && !isAbsolute(dataDir)) {
    throw new Error(`dataDir must be an absolute path: ${dataDir}`);
  }
  const filePath = dataDir ? join(dataDir, STANDING_JOB_GRANTS_FILENAME) : null;
  const grants = filePath ? loadGrants(filePath) : new Map<string, string>();
  const persist = (): void => {
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true });
    try {
      if (!lstatSync(filePath).isFile()) throw nonRegularGateFileError();
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'ENOENT') throw err;
    }
    const now = nowMs();
    const payload = {
      version: 1,
      grants: Array.from(grants, ([job_id, instructions_hash]) => ({
        job_id,
        instructions_hash,
        granted_at: now,
      })),
    };
    const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: OWNER_ONLY_FILE_MODE,
    });
    renameSync(tmp, filePath);
  };
  return {
    grant(jobId: string, instructionsHash: string): void {
      if (!jobId.trim() || !instructionsHash.trim()) return;
      grants.set(jobId, instructionsHash);
      persist();
    },
    revoke: (jobId: string): void => void (grants.delete(jobId) && persist()),
    isGranted: (jobId: string, hash: string): boolean => grants.get(jobId) === hash,
    list: (): readonly ScheduledJobContext[] =>
      Array.from(grants, ([job_id, instructions_hash]) => ({ job_id, instructions_hash })),
  };
}
