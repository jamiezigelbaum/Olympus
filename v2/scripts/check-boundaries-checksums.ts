// Rule 10 checksum manifest verifier for v2/scripts/check-boundaries.ts.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

export function checkChecksums(
  rootDir: string,
  checksumsPath: string,
  add: (rule: number, path: string, line: number, reason: string) => void,
): void {
  if (!existsSync(checksumsPath)) {
    add(10, checksumsPath, 1, 'checksums manifest file does not exist');
    return;
  }
  const rawChecksums = readFileSync(checksumsPath, 'utf8').trim();
  const expectedEntries: [string, string][] = [];
  let manifestBad = rawChecksums.length === 0;
  if (!manifestBad && rawChecksums.startsWith('{')) {
    try {
      const obj = JSON.parse(rawChecksums) as unknown;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        manifestBad = true;
      } else {
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (typeof v !== 'string' || !/^[a-f0-9]{64}$/i.test(v)) {
            manifestBad = true;
            break;
          }
          expectedEntries.push([k, v.toLowerCase()]);
        }
      }
    } catch {
      manifestBad = true;
    }
  } else if (!manifestBad) {
    for (const line of rawChecksums.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(trimmed);
      if (!m) {
        manifestBad = true;
        break;
      }
      expectedEntries.push([m[2]!.trim(), m[1]!.toLowerCase()]);
    }
  }
  if (manifestBad || expectedEntries.length === 0) {
    add(10, checksumsPath, 1, 'checksums manifest is empty or malformed');
    return;
  }
  for (const [relTarget, expectedSha] of expectedEntries) {
    const absTarget = resolve(rootDir, relTarget);
    if (!existsSync(absTarget) || !statSync(absTarget).isFile()) {
      add(10, relTarget, 1, 'protected file is missing');
      continue;
    }
    const actualSha = createHash('sha256').update(readFileSync(absTarget)).digest('hex');
    if (actualSha !== expectedSha) {
      const want = expectedSha.slice(0, 12);
      const got = actualSha.slice(0, 12);
      add(10, relTarget, 1, `protected-file checksum mismatch (expected ${want}, got ${got})`);
    }
  }
}
