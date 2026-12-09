// Must-catch self-test cases for Rules 1, 2, and 3.

import { writeFixture, type MustCatchCase } from './selftest-fixtures.ts';

export const RULES_1_3_MUST_CATCH: readonly MustCatchCase[] = [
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
      writeFixture(
        dir,
        'packages/memory-core/src/barrel.ts',
        "export { ok } from './store/db.ts';\n",
      );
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
    label: 'inspectImportedItems outside tools/migrate-v1/ (Amendment 47)',
    setup: (dir) => {
      writeFixture(
        dir,
        'packages/olympus/src/engine/bad-inspect.ts',
        'export async function f(store: { inspectImportedItems: () => void }) { store.inspectImportedItems(); }\n',
      );
      return { rootDir: dir };
    },
  },
  {
    rule: 3,
    label: 'withPendingConnector outside olympus/src/sources/ (Amendment 57)',
    setup: (dir) => {
      writeFixture(
        dir,
        'packages/olympus/src/engine/bad-pending.ts',
        'export async function f(queue: { withPendingConnector: () => void }) { queue.withPendingConnector(); }\n',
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
    label:
      'other mutating SQL, ATTACH, disallowed PRAGMAs, and non-builtin SQLite driver in tools/migrate-v1/src/read/ caught',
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
          '  "ATTACH DATABASE \'other.sqlite\' AS other",',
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
    rule: 3,
    label: 'SQLite read in a proving-ground/archive/ test other than generate.test.ts caught (A50)',
    minCount: 2,
    setup: (dir) => {
      writeFixture(
        dir,
        'proving-ground/archive/other.test.ts',
        "import { Database } from 'bun:sqlite';\nexport const db = Database;\nexport const q = 'SELECT id FROM items';\n",
      );
      return { rootDir: dir };
    },
  },
  {
    rule: 3,
    label: 'write in proving-ground/archive/generate.test.ts still caught (A50)',
    setup: (dir) => {
      writeFixture(
        dir,
        'proving-ground/archive/generate.test.ts',
        "export const q = 'INSERT INTO items (id) VALUES (1)';\n",
      );
      return { rootDir: dir };
    },
  },
];
