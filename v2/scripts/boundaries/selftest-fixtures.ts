// Shared fixture tree builders and case runner for check-boundaries --self-test.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CheckOptions, CheckReport } from './types.ts';

export interface MustCatchCase {
  readonly rule: number;
  readonly label: string;
  readonly minCount?: number;
  readonly setup: (dir: string) => CheckOptions;
}

export function writeFixture(baseDir: string, relPath: string, content: string): void {
  const full = join(baseDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

export function makeCleanTree(tempRoot: string, name: string): string {
  const dir = join(tempRoot, name);
  writeFixture(dir, 'testkit.ts', "export const ok = 'ok';\n");
  writeFixture(
    dir,
    'packages/memory-core/src/types.ts',
    'export const LEVEL_PRIVATE = 0 as const;\nexport const LEVEL_SECURE = 10 as const;\nexport const LEVEL_SECRET = 30 as const;\nexport type Level = 0 | 10 | 20 | 30;\n',
  );
  writeFixture(
    dir,
    'packages/memory-core/src/limits.ts',
    'export const LIMITS_MAX_COUNT = 75;\nexport const DEFAULT_LIMITS = { LIST_DEFAULT_LIMIT: 20 } as const;\n',
  );
  writeFixture(
    dir,
    'packages/memory-core/src/connectors/registry.ts',
    'export function createConnectorRegistry() { return {}; }\n',
  );
  writeFixture(dir, 'packages/memory-core/src/store/db.ts', 'export const ok = true;\n');
  writeFixture(dir, 'packages/olympus/src/gate/scope.ts', 'export const ok = true;\n');
  writeFixture(dir, 'packages/olympus/src/surfaces/cli/main.ts', 'export const ok = true;\n');
  writeFixture(dir, 'packages/models/src/index.ts', 'export const ok = true;\n');
  return dir;
}

export function runMustCatchCases(
  tempRoot: string,
  cases: readonly MustCatchCase[],
  runChecks: (options: CheckOptions) => CheckReport,
): boolean {
  let ok = true;
  for (let idx = 0; idx < cases.length; idx += 1) {
    const s = cases[idx]!;
    const report = runChecks(s.setup(makeCleanTree(tempRoot, `case-${idx}-rule-${s.rule}`)));
    const matched = report.breaches.filter((b) => b.rule === s.rule);
    const minExpected = s.minCount ?? 1;
    if (matched.length >= minExpected) {
      const b = matched[0]!;
      console.log(
        `SELF-TEST PASS [rule ${s.rule} — ${s.label}]: caught ${matched.length} breach(es), e.g. rule ${b.rule}: ${b.path}:${b.line}: ${b.reason}`,
      );
    } else {
      ok = false;
      console.error(
        `SELF-TEST FAIL [rule ${s.rule} — ${s.label}]: expected >= ${minExpected} rule ${s.rule} breach(es), got ${matched.length}`,
        report.breaches,
      );
    }
  }
  return ok;
}
