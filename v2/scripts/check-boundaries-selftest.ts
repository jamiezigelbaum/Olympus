// Self-test suite for v2/scripts/check-boundaries.ts.
// Verifies clean tree passes, every rule catches its planted breaches (including all freeze review E/H/I
// and Codex audit AST edge cases), and safe expressions / allowed callers pass cleanly.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CheckOptions, CheckReport } from './check-boundaries.ts';
import { runAmendment9SelfTests } from './check-boundaries-selftest-a9.ts';

function writeFixture(baseDir: string, relPath: string, content: string): void {
  const full = join(baseDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

function makeCleanTree(tempRoot: string, name: string): string {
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
  writeFixture(dir, 'packages/memory-core/src/connectors/registry.ts', 'export function createConnectorRegistry() { return {}; }\n');
  writeFixture(dir, 'packages/memory-core/src/store/db.ts', 'export const ok = true;\n');
  writeFixture(dir, 'packages/olympus/src/gate/scope.ts', 'export const ok = true;\n');
  writeFixture(dir, 'packages/olympus/src/surfaces/cli/main.ts', 'export const ok = true;\n');
  writeFixture(dir, 'packages/models/src/index.ts', 'export const ok = true;\n');
  return dir;
}

export function runBoundarySelfTest(runChecks: (options: CheckOptions) => CheckReport): boolean {
  const tempRoot = mkdtempSync(join(tmpdir(), 'olympus-boundaries-selftest-'));
  let ok = true;

  try {
    // 1. Clean tree + must-pass cases (E safe places, H identifier non-match, D.3 test/conformance, A.4/A.5 allowed callers, inline type import)
    const cleanDir = makeCleanTree(tempRoot, 'clean');
    writeFixture(cleanDir, 'connectors/files/src/index.ts', "import type { Connector } from '@olympus/memory-core';\nimport { helper } from './helper.ts';\nexport type C = Connector;\nexport { helper };\n");
    writeFixture(cleanDir, 'connectors/files/src/helper.ts', 'export const helper = 1;\n');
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
    if (cleanReport.breaches.length === 0 && cleanReport.numberOkByPackage['packages/olympus'] === 1) {
      console.log('SELF-TEST PASS [clean tree + safe places + allowed callers]: 0 breaches (number-ok tracked: packages/olympus=1)');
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
      console.log('SELF-TEST PASS [rule 3 — migrator read/ SELECT + PRAGMA query_only + built-in SQLite drivers]: 0 breaches');
    } else {
      ok = false;
      console.error('SELF-TEST FAIL [rule 3 — migrator read/ pass case]: unexpected breaches:', migratorReadReport.breaches);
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
        "  db.exec(\"INSERT INTO items (id) VALUES ('item-1')\");",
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
      console.log('SELF-TEST PASS [rule 3 — archive/v1-writer.ts write + grader/test/ & m0/ SELECT/PRAGMA query_only]: 0 breaches');
    } else {
      ok = false;
      console.error('SELF-TEST FAIL [rule 3 — proving-ground pass case]: unexpected breaches:', pgPassReport.breaches);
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
      console.log('SELF-TEST PASS [rule 7 — JSON ask filter source id/date/name not banned]: 0 breaches');
    } else {
      ok = false;
      console.error('SELF-TEST FAIL [rule 7 — JSON ask filter pass case]: unexpected breaches:', jsonAsksPassReport.breaches);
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
    if (sqlNumbersPassReport.breaches.length === 0 && sqlNumbersPassReport.numberOkByPackage['packages/memory-core'] === 1) {
      console.log('SELF-TEST PASS [rule 9 — SQL tier != 30, LIMIT ?, levels 10/20/30, and // number-ok pass]: 0 breaches');
    } else {
      ok = false;
      console.error('SELF-TEST FAIL [rule 9 — SQL numbers pass case]: unexpected result:', sqlNumbersPassReport);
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
      console.log('SELF-TEST PASS [rule 9 — DEFAULT_LIMITS allowed in test, conformance, testkit, proving-ground, and index.ts re-export]: 0 breaches');
    } else {
      ok = false;
      console.error('SELF-TEST FAIL [rule 9 — DEFAULT_LIMITS pass case]: unexpected breaches:', defaultLimitsPassReport.breaches);
    }

    // 2. Planted must-catch scenarios covering all 10 rules + E, H, I + Codex AST bypasses
    const mustCatch: readonly {
      rule: number;
      label: string;
      minCount?: number;
      setup: (dir: string) => CheckOptions;
    }[] = [
      {
        rule: 1,
        label: 'v1 multiline import and template dynamic import',
        minCount: 2,
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/olympus/src/bad.ts',
            "import {\n  x,\n} from '../../../../src/cli.ts';\nexport const d = (p: string) => import(`./${p}`);\nexport { x };\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 2,
        label: 'surface importing barrel that re-exports store (relative and @olympus/)',
        minCount: 2,
        setup: (dir) => {
          writeFixture(dir, 'packages/memory-core/src/barrel.ts', "export { ok } from './store/db.ts';\n");
          writeFixture(dir, 'packages/memory-core/src/index.ts', "export { ok } from './barrel.ts';\n");
          writeFixture(
            dir,
            'packages/olympus/src/surfaces/cli/bad.ts',
            "import { ok } from '../../../../memory-core/src/barrel.ts';\nimport { ok as ok2 } from '@olympus/memory-core';\nexport { ok, ok2 };\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 2,
        label: 'connector importing non-core package and calling fetch (H)',
        minCount: 2,
        setup: (dir) => {
          writeFixture(
            dir,
            'connectors/acme/src/index.ts',
            "import { ok } from '@olympus/olympus';\nexport async function run() { return fetch('https://example.test'); }\nexport { ok };\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'aliased createElevatedReadScope outside gate + standalone .sql + PRAGMA',
        minCount: 3,
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad.ts',
            "import { createElevatedReadScope as mint } from '@olympus/memory-core';\nexport const s = mint({ maxLevel: 10, callerId: 'x', reason: 'bad' });\nexport const q = 'PRAGMA journal_mode = WAL';\n",
          );
          writeFixture(dir, 'packages/olympus/src/engine/rogue.sql', 'SELECT 1;\n');
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'importSettledItem outside tools/migrate-v1/ (I / A.4)',
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad-import.ts',
            'export async function f(store: { importSettledItem: () => void }) { store.importSettledItem(); }\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'upsertOwnerRule & deleteOwnerRule outside gate/migrator (I / A.5)',
        minCount: 2,
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad-rules.ts',
            'export async function f(store: { upsertOwnerRule: () => void; deleteOwnerRule: () => void }) { store.upsertOwnerRule(); store.deleteOwnerRule(); }\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'owner-rule store write called from olympus/src/privacy/ (A.7)',
        minCount: 2,
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/olympus/src/privacy/bad-rules.ts',
            'export async function setRule(store: { upsertOwnerRule: () => void; deleteOwnerRule: () => void }) { store.upsertOwnerRule(); store.deleteOwnerRule(); }\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'INSERT in tools/migrate-v1/src/read/ caught',
        setup: (dir) => {
          writeFixture(
            dir,
            'tools/migrate-v1/src/read/bad-insert.ts',
            "export const q = 'INSERT INTO items (id) VALUES (1)';\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'other mutating SQL, ATTACH, disallowed PRAGMAs, and non-builtin SQLite driver in tools/migrate-v1/src/read/ caught',
        minCount: 11,
        setup: (dir) => {
          writeFixture(
            dir,
            'tools/migrate-v1/src/read/bad-mutating.ts',
            [
              "import Database from 'better-sqlite3';",
              'export const statements = [',
              '  Database,',
              "  'UPDATE items SET level = 0 WHERE id = 1',",
              "  'DELETE FROM items WHERE id = 1',",
              "  'REPLACE INTO items (id) VALUES (1)',",
              "  'CREATE TABLE tmp (id INTEGER)',",
              "  'ALTER TABLE items ADD COLUMN x TEXT',",
              "  'DROP TABLE items',",
              "  \"ATTACH DATABASE 'other.sqlite' AS other\",",
              "  'PRAGMA journal_mode = WAL',",
              "  'PRAGMA query_only = OFF',",
              "  'SELECT id FROM items; INSERT INTO items (id) VALUES (1)',",
              '];',
            ].join('\n') + '\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'SELECT in tools/migrate-v1/src/write/ caught',
        setup: (dir) => {
          writeFixture(
            dir,
            'tools/migrate-v1/src/write/bad-select.ts',
            "export const q = 'SELECT id, title FROM items';\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'built-in SQLite driver in tools/migrate-v1/src/write/ caught',
        setup: (dir) => {
          writeFixture(
            dir,
            'tools/migrate-v1/src/write/bad-driver.ts',
            "import { Database } from 'bun:sqlite';\nexport { Database };\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'INSERT and disallowed PRAGMA in proving-ground/grader/test/ caught',
        minCount: 2,
        setup: (dir) => {
          writeFixture(
            dir,
            'proving-ground/grader/test/bad-write.test.ts',
            "export const q1 = 'INSERT INTO items (id) VALUES (1)';\nexport const q2 = 'PRAGMA journal_mode = WAL';\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'INSERT in proving-ground/m0/ caught',
        setup: (dir) => {
          writeFixture(
            dir,
            'proving-ground/m0/bad-write.ts',
            "export const q = 'INSERT INTO items (id) VALUES (1)';\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'SELECT in proving-ground/grader/src/ caught',
        setup: (dir) => {
          writeFixture(
            dir,
            'proving-ground/grader/src/bad-select.ts',
            "export const q = 'SELECT id, title FROM items';\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'write and SQLite driver in proving-ground/archive/ outside v1-writer.ts caught',
        minCount: 2,
        setup: (dir) => {
          writeFixture(
            dir,
            'proving-ground/archive/other.ts',
            "import { Database } from 'bun:sqlite';\nexport const db = Database;\nexport const q = 'INSERT INTO items (id) VALUES (1)';\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 3,
        label: 'non-builtin SQLite driver in proving-ground/archive/v1-writer.ts caught',
        setup: (dir) => {
          writeFixture(
            dir,
            'proving-ground/archive/v1-writer.ts',
            "import Database from 'better-sqlite3';\nexport { Database };\n",
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 4,
        label: 'quoted source id outside connector folder and registry (H)',
        setup: (dir) => {
          writeFixture(dir, 'connectors/acme-chat/src/index.ts', 'export const id = "acme-chat";\n');
          writeFixture(dir, 'packages/olympus/src/engine/bad.ts', 'export const src = "acme-chat";\n');
          return { rootDir: dir };
        },
      },
      {
        rule: 5,
        label: 'adapter-only provider hostname leaked outside providers/',
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/models/src/providers/acme-inference.ts',
            'export const url = "https://api.acme-inference.example/v1";\n',
          );
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad.ts',
            'export const host = "https://api.acme-inference.example/chat";\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 6,
        label: 'banned old level name including compound identifier',
        minCount: 2,
        setup: (dir) => {
          const oldWord = ['pers', 'onal'].join('');
          const capOld = oldWord[0]!.toUpperCase() + oldWord.slice(1);
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad.ts',
            `export const tier = '${oldWord}';\nexport type ${capOld}Tier = number;\n`,
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 7,
        label: 'practice ask text and new RegExp question classifier in src/',
        minCount: 2,
        setup: (dir) => {
          const asksFile = join(dir, 'asks.md');
          writeFileSync(asksFile, '- What did Dr. Novak say about the Lisbon invoice?\n', 'utf8');
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad.ts',
            'export const q = "What did Dr. Novak say about the Lisbon invoice?";\nexport const r = new RegExp("how many emails", "i");\n',
          );
          return { rootDir: dir, asksPath: asksFile };
        },
      },
      {
        rule: 7,
        label: 'JSON ask file bans question and follow_up.question text while ignoring filter source id',
        minCount: 2,
        setup: (dir) => {
          const asksFile = join(dir, 'asks.practice.json');
          writeFileSync(
            asksFile,
            JSON.stringify({
              schema_version: 1,
              asks: [
                {
                  id: 'ask-1',
                  question: 'What did Dr. Novak say about the Lisbon invoice?',
                  filter: { source: 'whatsapp.messages', author: 'Dr. Helena Novak-Vargas' },
                  follow_up: { question: 'Which ceramic kiln schedule did she attach?' },
                },
              ],
            }),
            'utf8',
          );
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad-json-ask.ts',
            [
              'export const q1 = "What did Dr. Novak say about the Lisbon invoice?";',
              'export const q2 = "Which ceramic kiln schedule did she attach?";',
            ].join('\n') + '\n',
          );
          return { rootDir: dir, asksPath: asksFile };
        },
      },
      {
        rule: 8,
        label: 'file exceeding 800 physical lines',
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/olympus/src/engine/huge.ts',
            Array.from({ length: 805 }, (_, i) => `export const v${i} = true;`).join('\n') + '\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 9,
        label: 'all Section E bare integers (>2) + destructured disallowed env var',
        minCount: 10,
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad-numbers.ts',
            [
              'declare function sleep(ms: number): Promise<void>;',
              'export async function bad(items: unknown[]) {',
              '  setTimeout(() => {}, 30000);',
              '  let requestTimeout = 0; requestTimeout = 5000;',
              '  const stallMs = 30000;',
              '  const cfg = { timeoutMs: 5000 };',
              '  const TIMEOUT_MS = 30_000;',
              '  const MAX_RETRIES = 4;',
              '  await sleep(2000);',
              '  const pageSize = 100;',
              '  if (items.length > 500) return { requestTimeout, stallMs, cfg, TIMEOUT_MS, MAX_RETRIES, pageSize };',
              '  const { OLYMPUS_SECRET_FLAG } = process.env;',
              '  return OLYMPUS_SECRET_FLAG;',
              '}',
            ].join('\n') + '\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 9,
        label: 'non-unit-factor multiplication (sleep(attempt * 2000))',
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad-backoff.ts',
            [
              'declare function sleep(ms: number): Promise<void>;',
              'export async function retry(attempt: number) {',
              '  await sleep(attempt * 2000);',
              '}',
            ].join('\n') + '\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 9,
        label: 'SQL integer > 2 in store/** (LIMIT 100, template snippet 16, PRAGMA 5000)',
        minCount: 4,
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/memory-core/src/store/bad-sql.ts',
            [
              'export function badSql(col: string) {',
              "  const q1 = 'SELECT id FROM items WHERE tier != 30 LIMIT 100';",
              "  const q2 = `SELECT id, snippet(chunks_fts, 0, '[', ']', '...', 16) FROM chunks_fts WHERE ${col} = ? LIMIT 50`;",
              "  const q3 = 'PRAGMA busy_timeout = 5000';",
              '  return { q1, q2, q3 };',
              '}',
            ].join('\n') + '\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 9,
        label: 'DEFAULT_LIMITS import, renamed re-export, and property/bracket read in product code (A8)',
        minCount: 5,
        setup: (dir) => {
          writeFixture(
            dir,
            'connectors/acme/src/bad-limits.ts',
            [
              "import { DEFAULT_LIMITS } from '@olympus/memory-core';",
              'export const stop = DEFAULT_LIMITS.CONNECTOR_OVERLAP_STOP_ITEMS;',
            ].join('\n') + '\n',
          );
          writeFixture(
            dir,
            'packages/olympus/src/engine/bad-reexport.ts',
            [
              "export { DEFAULT_LIMITS as FALLBACK_LIMITS } from '@olympus/memory-core';",
              "import * as core from '@olympus/memory-core';",
              'export const a = core.DEFAULT_LIMITS.LIST_DEFAULT_LIMIT;',
              "export const b = core['DEFAULT_LIMITS'];",
            ].join('\n') + '\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 9,
        label: 'no fallback (?? DEFAULT_LIMITS) and optional limits?: / Limits | undefined in product deps (A8)',
        minCount: 4,
        setup: (dir) => {
          writeFixture(
            dir,
            'packages/models/src/bad-deps.ts',
            [
              "import type { Limits } from '@olympus/memory-core';",
              'export interface RouterDeps { readonly limits?: Limits; }',
              'export interface StoreOpts { readonly limits: Limits | undefined; }',
              'export function createRouter(deps: RouterDeps, limits?: Limits) {',
              '  const active = deps.limits ?? DEFAULT_LIMITS;',
              '  return { active, limits };',
              '}',
            ].join('\n') + '\n',
          );
          return { rootDir: dir };
        },
      },
      {
        rule: 10,
        label: 'protected-file checksum mismatch and empty manifest',
        setup: (dir) => {
          const checksumsFile = join(dir, 'checksums.json');
          writeFileSync(
            checksumsFile,
            JSON.stringify({ 'packages/olympus/src/gate/scope.ts': '0'.repeat(64) }),
            'utf8',
          );
          return { rootDir: dir, checksumsPath: checksumsFile };
        },
      },
      {
        rule: 10,
        label: 'empty supplied checksum manifest rejected',
        setup: (dir) => {
          const checksumsFile = join(dir, 'empty-checksums.json');
          writeFileSync(checksumsFile, '{}', 'utf8');
          return { rootDir: dir, checksumsPath: checksumsFile };
        },
      },
    ];

    for (let idx = 0; idx < mustCatch.length; idx += 1) {
      const s = mustCatch[idx]!;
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

    if (!runAmendment9SelfTests({ tempRoot, makeCleanTree, writeFixture, runChecks })) {
      ok = false;
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  return ok;
}
