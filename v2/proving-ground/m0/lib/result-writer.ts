/**
 * Single validated result writer (Rule 2).
 *
 * Every test writes its JSON output through writeValidatedResult().
 * If schema validation fails, nothing is written to <out-dir>/<test>.json
 * (any stale output is removed) and the process fails with a safe error code.
 * Diagnostic logs (which may mention filenames/traces locally) go strictly to
 * <out-dir>/logs/<test>.log and are never copied off the proving ground.
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ERROR_CODES, SCRIPT_FILE_IDS, TestId } from './schemas.ts';
import { validateResult } from './validate.ts';

export type ErrorCode = (typeof ERROR_CODES)[number];
export type ScriptFileId = (typeof SCRIPT_FILE_IDS)[number];

export interface SafeError {
  code: ErrorCode;
  file_id: ScriptFileId;
  line: number;
}

export function detectPlatform(): 'linux' | 'darwin' {
  return process.platform === 'darwin' ? 'darwin' : 'linux';
}

export function detectArch(): 'x64' | 'arm64' {
  return process.arch === 'arm64' ? 'arm64' : 'x64';
}

export function detectDataMode(dataDir: string): 'real' | 'synthetic' {
  return existsSync(join(dataDir, '.synthetic-marker')) ? 'synthetic' : 'real';
}

export function localLog(outDir: string, testId: TestId, message: string): void {
  const logDir = join(outDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const ts = new Date().toISOString();
  appendFileSync(join(logDir, `${testId}.log`), `[${ts}] ${message}\n`, 'utf8');
}

export function makeError(code: ErrorCode, file_id: ScriptFileId, line: number): SafeError {
  return { code, file_id, line };
}

export function writeValidatedResult(outDir: string, testId: TestId, payload: unknown): string {
  mkdirSync(outDir, { recursive: true });
  const target = join(outDir, `${testId}.json`);
  const validation = validateResult(testId, payload);
  if (!validation.ok) {
    if (existsSync(target)) rmSync(target, { force: true });
    const summary = validation.failures.map((f) => `${f.path}: ${f.reason}`).join('; ');
    localLog(outDir, testId, `VALIDATION_FAILED: ${summary}`);
    throw new Error(`validation_failed (${testId}): ${summary}`);
  }
  const tmp = `${target}.tmp.${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  return target;
}
