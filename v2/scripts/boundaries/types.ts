// Shared types and file-classification helpers for v2/scripts/check-boundaries.ts.

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type ts from 'typescript';

export interface Breach {
  readonly rule: number;
  readonly path: string;
  readonly line: number;
  readonly reason: string;
}

export interface CheckReport {
  readonly breaches: readonly Breach[];
  readonly warnings: readonly string[];
  readonly notes: readonly string[];
  readonly numberOkByPackage: Readonly<Record<string, number>>;
}

export interface CheckOptions {
  readonly rootDir: string;
  readonly asksPath?: string;
  readonly checksumsPath?: string;
}

export type AddBreach = (rule: number, path: string, line: number, reason: string) => void;

export interface ParsedCodeFile {
  readonly raw: string;
  readonly rawLines: string[];
  readonly sf: ts.SourceFile;
}

export const COMPOSITION_ROOT = 'packages/olympus/src/engine/main.ts';
/**
 * The migrator's entry (L0 Amendment 45). It takes the data folder's hold before it opens the store,
 * and it is the only file under tools/migrate-v1 that value-imports the store.
 */
export const MIGRATOR_ENTRY = 'tools/migrate-v1/src/main.ts';

export const isCodeFile = (rel: string): boolean => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(rel);
export const isTextScannedFile = (rel: string): boolean =>
  /\.(ts|tsx|mts|cts|js|mjs|cjs|sql|yaml|yml|md|json)$/.test(rel);
export const isSrcFile = (rel: string): boolean => /(^|\/)src\//.test(rel) && isCodeFile(rel);
export const isAuthoredCode = (rel: string): boolean =>
  isCodeFile(rel) &&
  (isSrcFile(rel) || /(^|\/)conformance\//.test(rel) || rel.startsWith('scripts/'));
export const isTestOrConformance = (rel: string): boolean =>
  /(^|\/)(test|conformance)\//.test(rel) || /\.test\.ts$/.test(rel);
export const isProductScope = (rel: string): boolean =>
  rel.startsWith('packages/') || rel.startsWith('connectors/') || rel.startsWith('tools/');
export const isCheckerFile = (rel: string): boolean =>
  rel.startsWith('scripts/check-boundaries') || rel.startsWith('scripts/boundaries/');

export const packageOwnerOf = (rel: string): string | null => {
  const m = /^(packages\/[^/]+|connectors\/[^/]+|tools\/[^/]+|proving-ground)(?:\/|$)/.exec(rel);
  return m ? m[1]! : null;
};

export function countPhysicalLines(raw: string): number {
  if (raw.length === 0) return 0;
  const parts = raw.split('\n');
  return raw.endsWith('\n') ? parts.length - 1 : parts.length;
}

export function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// Carried rule data (Amendment 12): rules 5 and 9 do not read it, and rule 8's per-file limit does
// not apply (its lines still count toward the package ceiling). By exact path only.
export const CARRIED_RULE_DATA: ReadonlySet<string> = new Set([
  'packages/memory-core/src/secrets/patterns.ts',
]);
