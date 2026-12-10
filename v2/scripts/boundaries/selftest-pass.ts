// Clean-tree and allowed-caller pass cases for check-boundaries --self-test.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeCleanTree, writeFixture } from './selftest-fixtures.ts';
import type { CheckOptions, CheckReport } from './types.ts';

export function runPassSelfTests(
  tempRoot: string,
  runChecks: (options: CheckOptions) => CheckReport,
): boolean {
  let ok = true;

  // 1. Clean tree + must-pass cases (E safe places, H identifier non-match, D.3 test/conformance, A.4/A.5 allowed callers, inline type import)
  const cleanDir = makeCleanTree(tempRoot, 'clean');
  writeFixture(
    cleanDir,
    'connectors/files/src/index.ts',
    "import type { Connector } from '@olympus/memory-core';\nimport { helper } from './helper.ts';\nexport type C = Connector;\nexport { helper };\n",
  );
  writeFixture(cleanDir, 'connectors/files/src/helper.ts', 'export const helper = 1;\n');
  writeFixture(
    cleanDir,
    'packages/olympus/src/engine/main.ts',
    "import { homedir } from 'node:os';\nexport const facts = { env: process.env, home: homedir(), cwd: process.cwd() };\n",
  );
  writeFixture(
    cleanDir,
    'packages/extract/test/child-env.test.ts',
    'export const inherited = Object.keys(process.env).length + (process.env.HOME ?? "").length;\n',
  );
  writeFixture(
    cleanDir,
    'packages/olympus/src/engine/safe-places.ts',
    [
      "import { type Store } from '@olympus/memory-core';",
      'export type S = Store;',
      'export function safeExamples(arr: number[], n: number, ms: number, status: number): unknown {',
      '  const files = [arr[3], n.toString(16), ms / 1000, status === 404];',
      '  const padded = String(n).padStart(4, "0");',
      '  const ivBytes = 16; // number-ok: AES-GCM IV size',
      '  return { files, padded, ivBytes };',
      '}',
    ].join('\n') + '\n',
  );
  writeFixture(
    cleanDir,
    'packages/olympus/src/surfaces/cli/type-only.ts',
    "import { type Store } from '../../../memory-core/src/contracts/store.ts';\nexport type S = Store;\n",
  );
  writeFixture(
    cleanDir,
    'packages/olympus/src/gate/rules.ts',
    'export async function apply(store: { upsertOwnerRule: () => void; deleteOwnerRule: () => void }) { store.upsertOwnerRule(); store.deleteOwnerRule(); }\n',
  );
  writeFixture(
    cleanDir,
    'packages/olympus/src/sources/pairing.ts',
    'export async function pair(queue: { withPendingConnector: () => void }) { queue.withPendingConnector(); }\n',
  );
  writeFixture(
    cleanDir,
    'tools/migrate-v1/src/write.ts',
    'export async function migrate(store: { importSettledItem: () => void; upsertOwnerRule: () => void }) { store.importSettledItem(); store.upsertOwnerRule(); }\n',
  );
  writeFixture(
    cleanDir,
    'packages/memory-core/test/scope-allowed.test.ts',
    "import { createElevatedReadScope } from '../src/types.ts';\nexport const s = createElevatedReadScope({ maxLevel: 10, callerId: 't', reason: 'test' });\n",
  );
  writeFixture(
    cleanDir,
    'packages/models/src/providers/acme-inference.ts',
    'export const endpoint = "https://api.acme-inference.example/v1";\n',
  );
  writeFixture(
    cleanDir,
    'packages/models/src/router.ts',
    "import { endpoint } from './providers/acme-inference.ts';\nexport const active = endpoint;\n",
  );

  const cleanReport = runChecks({ rootDir: cleanDir });
  if (
    cleanReport.breaches.length === 0 &&
    cleanReport.numberOkByPackage['packages/olympus'] === 1
  ) {
    console.log(
      'SELF-TEST PASS [clean tree + safe places + allowed callers]: 0 breaches (number-ok tracked: packages/olympus=1)',
    );
  } else {
    ok = false;
    console.error('SELF-TEST FAIL [clean tree]: unexpected result:', cleanReport);
  }

  // 1b. Rule 3 migrator read/ exemption: SELECT, PRAGMA query_only, and built-in SQLite drivers pass
  const migratorReadDir = makeCleanTree(tempRoot, 'migrator-read-pass');
  writeFixture(
    migratorReadDir,
    'tools/migrate-v1/src/read/v1-sql.ts',
    [
      'export async function readV1(useBun: boolean, cols: string) {',
      "  const driver = useBun ? await import('bun:sqlite') : await import('node:sqlite');",
      "  const pragmaOn = 'PRAGMA query_only = ON;';",
      "  const pragmaRead = 'PRAGMA query_only';",
      "  const query = 'SELECT id, title FROM items WHERE tombstoned = 0';",
      '  const dynQuery = `SELECT id, ${cols} FROM items ORDER BY id ASC`;',
      '  return { driver, pragmaOn, pragmaRead, query, dynQuery };',
      '}',
    ].join('\n') + '\n',
  );
  const migratorReadReport = runChecks({ rootDir: migratorReadDir });
  if (migratorReadReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rule 3 — migrator read/ SELECT + PRAGMA query_only + built-in SQLite drivers]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 3 — migrator read/ pass case]: unexpected breaches:',
      migratorReadReport.breaches,
    );
  }

  // 1d. Amendment 50: generate.test.ts reads the made-up archive (built-in driver + SELECT); the
  // proving ground (no src/) is counted by non-test .ts lines, so tests and m0/ over the ceiling pass
  const a50Dir = makeCleanTree(tempRoot, 'a50-pass');
  writeFixture(
    a50Dir,
    'proving-ground/archive/generate.test.ts',
    [
      "import { Database } from 'bun:sqlite';",
      'export function readBack(path: string) {',
      '  using db = new Database(path, { readonly: true });',
      "  return db.query('SELECT id FROM items WHERE id = ?').all('item-1');",
      '}',
    ].join('\n') + '\n',
  );
  writeFixture(
    a50Dir,
    'proving-ground/grader/part.ts',
    Array.from({ length: 700 }, (_, i) => `export const p${i} = true;`).join('\n') + '\n',
  );
  for (let f = 0; f < 9; f++) {
    writeFixture(
      a50Dir,
      `proving-ground/grader/test/part-${f}.test.ts`,
      Array.from({ length: 720 }, (_, i) => `export const t${i} = true;`).join('\n') + '\n',
    );
    writeFixture(
      a50Dir,
      `proving-ground/m0/lib/part-${f}.ts`,
      Array.from({ length: 720 }, (_, i) => `export const m${i} = true;`).join('\n') + '\n',
    );
  }
  const a50Report = runChecks({ rootDir: a50Dir });
  if (a50Report.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [A50 — generate.test.ts reads the archive; proving ground counted without tests or m0/]: 0 breaches',
    );
  } else {
    ok = false;
    console.error('SELF-TEST FAIL [A50 pass case]: unexpected breaches:', a50Report.breaches);
  }

  // 1c. Rule 3 proving-ground exemptions: SELECT/PRAGMA query_only in grader/test/ & m0/, and built-in driver + writes in archive/v1-writer.ts pass
  const pgPassDir = makeCleanTree(tempRoot, 'proving-ground-rule3-pass');
  writeFixture(
    pgPassDir,
    'proving-ground/archive/v1-writer.ts',
    [
      "import { Database } from 'bun:sqlite';",
      'export function writeFixtureStore(path: string) {',
      '  const db = new Database(path);',
      "  db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE items (id TEXT PRIMARY KEY);');",
      '  db.exec("INSERT INTO items (id) VALUES (\'item-1\')");',
      '  return db;',
      '}',
    ].join('\n') + '\n',
  );
  writeFixture(
    pgPassDir,
    'proving-ground/grader/test/verify.test.ts',
    [
      "import { Database } from 'bun:sqlite';",
      'export function countItems(path: string) {',
      '  const db = new Database(path, { readonly: true });',
      "  db.exec('PRAGMA query_only = ON;');",
      "  return db.query('SELECT COUNT(*) as n FROM items').get();",
      '}',
    ].join('\n') + '\n',
  );
  writeFixture(
    pgPassDir,
    'proving-ground/m0/lib/v1-sql.ts',
    [
      "import { Database } from 'bun:sqlite';",
      'export function openRo(path: string) {',
      '  const db = new Database(path, { readonly: true });',
      "  db.exec('PRAGMA query_only = ON;');",
      "  db.query('SELECT 1 FROM sqlite_master LIMIT 1').get();",
      '  return db;',
      '}',
    ].join('\n') + '\n',
  );
  const pgPassReport = runChecks({ rootDir: pgPassDir });
  if (pgPassReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rule 3 — archive/v1-writer.ts write + grader/test/ & m0/ SELECT/PRAGMA query_only]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 3 — proving-ground pass case]: unexpected breaches:',
      pgPassReport.breaches,
    );
  }

  // 1d. Rule 7 JSON asks: filter values (source ids, dates, names) do not become banned strings
  const jsonAsksPassDir = makeCleanTree(tempRoot, 'rule7-json-filter-pass');
  const jsonAsksPassFile = join(jsonAsksPassDir, 'asks.practice.json');
  writeFileSync(
    jsonAsksPassFile,
    JSON.stringify(
      {
        schema_version: 1,
        asks: [
          {
            id: 'ask-filter-1',
            question: 'What did Dr. Novak say about the Lisbon invoice?',
            filter: {
              source: 'whatsapp.messages',
              after: '2026-01-01T00:00:00.000Z',
              author: 'Dr. Helena Novak-Vargas',
            },
            follow_up: {
              question: 'Which ceramic kiln schedule did she attach?',
            },
          },
        ],
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  writeFixture(
    jsonAsksPassDir,
    'packages/olympus/src/engine/filter-values-ok.ts',
    [
      "export const src = 'whatsapp.messages';",
      "export const since = '2026-01-01T00:00:00.000Z';",
      "export const author = 'Dr. Helena Novak-Vargas';",
    ].join('\n') + '\n',
  );
  const jsonAsksPassReport = runChecks({ rootDir: jsonAsksPassDir, asksPath: jsonAsksPassFile });
  if (jsonAsksPassReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rule 7 — JSON ask filter source id/date/name not banned]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 7 — JSON ask filter pass case]: unexpected breaches:',
      jsonAsksPassReport.breaches,
    );
  }

  // 1e. Rule 9 SQL integers in store/**: level values (10, 20, 30), bound parameters (LIMIT ?), <= 2, and // number-ok pass
  const sqlNumbersPassDir = makeCleanTree(tempRoot, 'rule9-sql-numbers-pass');
  writeFixture(
    sqlNumbersPassDir,
    'packages/memory-core/src/store/sql-ok.ts',
    [
      'export function validSql(col: string) {',
      "  const q1 = 'SELECT id FROM items WHERE tier != 30 LIMIT ?';",
      '  const q2 = `SELECT id FROM items WHERE tier IN (0, 10, 20, 30) AND ${col} = 1 LIMIT 2`;',
      "  const q3 = 'SELECT id FROM items LIMIT 50'; // number-ok: bounded diagnostic query",
      "  const label = 'exact-float32';",
      '  return { q1, q2, q3, label };',
      '}',
    ].join('\n') + '\n',
  );
  const sqlNumbersPassReport = runChecks({ rootDir: sqlNumbersPassDir });
  if (
    sqlNumbersPassReport.breaches.length === 0 &&
    sqlNumbersPassReport.numberOkByPackage['packages/memory-core'] === 1
  ) {
    console.log(
      'SELF-TEST PASS [rule 9 — SQL tier != 30, LIMIT ?, levels 10/20/30, and // number-ok pass]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 9 — SQL numbers pass case]: unexpected result:',
      sqlNumbersPassReport,
    );
  }

  // 1f. Rule 9 DEFAULT_LIMITS allowed places: test, conformance, testkit.ts, proving-ground, and memory-core/src/index.ts re-export
  const defaultLimitsPassDir = makeCleanTree(tempRoot, 'rule9-default-limits-pass');
  writeFixture(
    defaultLimitsPassDir,
    'packages/memory-core/src/index.ts',
    "export * from './limits.ts';\nexport { DEFAULT_LIMITS } from './limits.ts';\n",
  );
  writeFixture(
    defaultLimitsPassDir,
    'packages/memory-core/test/limits-allowed.test.ts',
    "import { DEFAULT_LIMITS } from '../src/limits.ts';\nexport const n = DEFAULT_LIMITS.LIST_DEFAULT_LIMIT;\n",
  );
  writeFixture(
    defaultLimitsPassDir,
    'packages/memory-core/conformance/limits-allowed.ts',
    "import { DEFAULT_LIMITS } from '../src/limits.ts';\nexport interface Opts { readonly limits?: typeof DEFAULT_LIMITS; }\nexport const d = DEFAULT_LIMITS;\n",
  );
  writeFixture(
    defaultLimitsPassDir,
    'testkit.ts',
    "import { DEFAULT_LIMITS } from './packages/memory-core/src/limits.ts';\nexport const d = DEFAULT_LIMITS;\n",
  );
  writeFixture(
    defaultLimitsPassDir,
    'proving-ground/limits-allowed.ts',
    "import { DEFAULT_LIMITS } from '../packages/memory-core/src/limits.ts';\nexport const d = DEFAULT_LIMITS;\n",
  );
  const defaultLimitsPassReport = runChecks({ rootDir: defaultLimitsPassDir });
  if (defaultLimitsPassReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rule 9 — DEFAULT_LIMITS allowed in test, conformance, testkit, proving-ground, and index.ts re-export]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 9 — DEFAULT_LIMITS pass case]: unexpected breaches:',
      defaultLimitsPassReport.breaches,
    );
  }

  // Amendment 12: secrets/patterns.ts is carried rule data (rules 5, 9 and the per-file limit skip it).
  const carriedDir = makeCleanTree(tempRoot, 'carried-rule-data');
  writeFixture(
    carriedDir,
    'packages/memory-core/src/secrets/patterns.ts',
    Array.from({ length: 805 }, (_, i) => `export const p${i} = { minLength: ${i + 20} };`).join(
      '\n',
    ) + '\n',
  );
  const carriedReport = runChecks({ rootDir: carriedDir });
  if (carriedReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rules 8, 9 — carried secrets/patterns.ts: numbers and 805 lines allowed (A12)]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rules 8, 9 — carried secrets/patterns.ts pass case]: unexpected breaches:',
      carriedReport.breaches,
    );
  }

  return ok;
}
