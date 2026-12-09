// Must-catch self-test cases for Rules 4 through 10.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFixture, type MustCatchCase } from './selftest-fixtures.ts';

export const RULES_4_10_MUST_CATCH: readonly MustCatchCase[] = [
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
    label:
      'JSON ask file bans question and follow_up.question text while ignoring filter source id',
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
    label: 'environment, home, temporary folder and working directory below an entry point',
    minCount: 5,
    setup: (dir) => {
      writeFixture(
        dir,
        'packages/olympus/src/engine/ambient.ts',
        [
          "import { homedir, tmpdir } from 'node:os';",
          "import os from 'node:os';",
          'export const a = process.env.OLYMPUS_DATA_DIR;',
          'export const b = homedir();',
          'export const c = tmpdir();',
          'export const d = process.cwd();',
          'export const e = os.homedir();',
        ].join('\n') + '\n',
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
    label:
      'DEFAULT_LIMITS import, renamed re-export, and property/bracket read in product code (A8)',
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
    label:
      'no fallback (?? DEFAULT_LIMITS) and optional limits?: / Limits | undefined in product deps (A8)',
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
  {
    rule: 9,
    label: 'a number above 2 in secrets/index.ts still fails (only patterns.ts is carried, A12)',
    setup: (dir) => {
      writeFixture(
        dir,
        'packages/memory-core/src/secrets/index.ts',
        'export const stallMs = 30000;\n',
      );
      return { rootDir: dir };
    },
  },
  {
    rule: 8,
    label: 'a second file over 800 lines in secrets/ still fails (A12)',
    setup: (dir) => {
      writeFixture(
        dir,
        'packages/memory-core/src/secrets/huge.ts',
        Array.from({ length: 805 }, (_, i) => `export const v${i} = true;`).join('\n') + '\n',
      );
      return { rootDir: dir };
    },
  },
  {
    rule: 8,
    label: 'proving ground (no src/) over its ceiling by non-test .ts lines caught (A50)',
    setup: (dir) => {
      for (let f = 0; f < 9; f++)
        writeFixture(
          dir,
          `proving-ground/grader/part-${f}.ts`,
          Array.from({ length: 720 }, (_, i) => `export const v${i} = true;`).join('\n') + '\n',
        );
      return { rootDir: dir };
    },
  },
];
