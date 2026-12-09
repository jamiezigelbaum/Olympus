// Amendment 16 self-test cases for v2/scripts/check-boundaries.ts:
// - Rule 3's two database-driver checks (runtime SQLite driver or memory-core/src/store/driver.ts;
//   SQL text outside the store) exempt `packages/memory-core/test/store/**` and nothing wider.
// - A file under `packages/memory-core/test/store/` importing `bun:sqlite`, importing
//   `../../src/store/driver.ts`, and holding `PRAGMA` and `CREATE TRIGGER` strings passes.
// - The same file under `packages/memory-core/test/` outside `store/`, under
//   `packages/olympus/test/`, under `connectors/`, and under any `src/` still fails.

import type { SelfTestHelpers } from './check-boundaries-selftest-a9.ts';

function makeDriverProbeSource(driverImport: string): string {
  return (
    [
      "import { Database } from 'bun:sqlite';",
      `import { openDatabase } from '${driverImport}';`,
      "export const pragmaSql = 'PRAGMA wal_checkpoint(TRUNCATE)';",
      "export const triggerSql = 'CREATE TRIGGER reject_x BEFORE INSERT ON items BEGIN SELECT 1; END';",
      'export const refs = [Database, openDatabase];',
    ].join('\n') + '\n'
  );
}

export function runAmendment16SelfTests(helpers: SelfTestHelpers): boolean {
  const { tempRoot, makeCleanTree, writeFixture, runChecks } = helpers;
  let ok = true;

  // 1. Pass case: packages/memory-core/test/store/** may import bun:sqlite & store/driver.ts and hold PRAGMA + CREATE TRIGGER
  const passDir = makeCleanTree(tempRoot, 'a16-store-tests-pass');
  writeFixture(
    passDir,
    'packages/memory-core/test/store/journal-probe.test.ts',
    makeDriverProbeSource('../../src/store/driver.ts'),
  );
  writeFixture(
    passDir,
    'packages/memory-core/test/store/nested/helper.ts',
    makeDriverProbeSource('../../../src/store/driver.ts'),
  );

  const passReport = runChecks({ rootDir: passDir });
  if (passReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rule 3 — A16 packages/memory-core/test/store/** may import bun:sqlite, store/driver.ts, PRAGMA, CREATE TRIGGER]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 3 — A16 store test pass case]: unexpected breaches:',
      passReport.breaches,
    );
  }

  // 2. Must-catch cases: the same file everywhere outside packages/memory-core/test/store/** still fails all 4 Rule 3 checks
  const mustFailTargets: readonly {
    readonly label: string;
    readonly relPath: string;
    readonly driverImport: string;
  }[] = [
    {
      label: 'packages/memory-core/test/ outside store/',
      relPath: 'packages/memory-core/test/outside-store.test.ts',
      driverImport: '../src/store/driver.ts',
    },
    {
      label: 'packages/memory-core/test/store-adjacent prefix',
      relPath: 'packages/memory-core/test/store-adjacent.test.ts',
      driverImport: '../src/store/driver.ts',
    },
    {
      label: 'packages/olympus/test/',
      relPath: 'packages/olympus/test/bad-driver.test.ts',
      driverImport: '../../memory-core/src/store/driver.ts',
    },
    {
      label: 'connectors/ test',
      relPath: 'connectors/acme/test/bad-driver.test.ts',
      driverImport: '../../../packages/memory-core/src/store/driver.ts',
    },
    {
      label: 'connectors/ src',
      relPath: 'connectors/acme/src/bad-driver.ts',
      driverImport: '../../../packages/memory-core/src/store/driver.ts',
    },
    {
      label: 'packages/memory-core/src/ outside store/',
      relPath: 'packages/memory-core/src/verbs/bad-driver.ts',
      driverImport: '../store/driver.ts',
    },
    {
      label: 'packages/olympus/src/',
      relPath: 'packages/olympus/src/engine/bad-driver.ts',
      driverImport: '../../../memory-core/src/store/driver.ts',
    },
  ];

  for (let i = 0; i < mustFailTargets.length; i += 1) {
    const target = mustFailTargets[i]!;
    const dir = makeCleanTree(tempRoot, `a16-rule3-catch-${i}`);
    writeFixture(dir, target.relPath, makeDriverProbeSource(target.driverImport));
    const report = runChecks({ rootDir: dir });
    const rule3 = report.breaches.filter((b) => b.rule === 3 && b.path === target.relPath);
    const hasSqliteDriver = rule3.some((b) => b.reason.includes('imports SQL driver "bun:sqlite"'));
    const hasStoreDriver = rule3.some((b) =>
      b.reason.includes('imports store internal "store/driver.ts"'),
    );
    const sqlCount = rule3.filter((b) =>
      b.reason.includes('SQL statement found outside memory-core/src/store/**'),
    ).length;

    if (hasSqliteDriver && hasStoreDriver && sqlCount >= 2) {
      const first = rule3[0]!;
      console.log(
        `SELF-TEST PASS [rule 3 — A16 ${target.label}]: caught ${rule3.length} breach(es), e.g. rule ${first.rule}: ${first.path}:${first.line}: ${first.reason}`,
      );
    } else {
      ok = false;
      console.error(
        `SELF-TEST FAIL [rule 3 — A16 ${target.label}]: expected bun:sqlite + store/driver.ts + 2 SQL breaches, got:`,
        report.breaches,
      );
    }
  }

  return ok;
}
