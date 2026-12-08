import { cpSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks } from '../../../scripts/check-boundaries.ts';
import { fail, test, withTempDir } from '../../../testkit.ts';

test('L8 fixture helpers respect the SQLite and SQL boundaries', () =>
  withTempDir('olympus-l8-fixture-boundary-', (rootDir) => {
    const laneTests = 'tools/migrate-v1/test';
    mkdirSync(join(rootDir, laneTests), { recursive: true });
    cpSync(dirname(fileURLToPath(import.meta.url)), join(rootDir, laneTests), { recursive: true });

    const violations = runChecks({ rootDir }).breaches.filter(
      ({ path, rule }) => rule === 3 && path.startsWith(`${laneTests}/`),
    );
    if (violations.length) {
      const sample = violations
        .slice(0, 4)
        .map(({ path, line, reason }) => `${path}:${line}: ${reason}`);
      fail(`${violations.length} L8 test files' rule 3 violations\n${sample.join('\n')}`);
    }
  }));
