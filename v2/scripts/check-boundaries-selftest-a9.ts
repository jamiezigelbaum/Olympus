// Amendment 9 self-test cases for v2/scripts/check-boundaries.ts:
// - Rule 3: `undoOwnerRuleChange` restricted to `olympus/src/gate/` and `tools/migrate-v1/`
// - Rule 3: `store/driver.ts`, `store/migrate.ts`, and `store/vectors.ts` forbidden outside
//   `memory-core/src/store/` (unit tests excepted)

import type { CheckOptions, CheckReport } from './check-boundaries.ts';

export interface SelfTestHelpers {
  readonly tempRoot: string;
  readonly makeCleanTree: (tempRoot: string, name: string) => string;
  readonly writeFixture: (baseDir: string, relPath: string, content: string) => void;
  readonly runChecks: (options: CheckOptions) => CheckReport;
}

export function runAmendment9SelfTests(helpers: SelfTestHelpers): boolean {
  const { tempRoot, makeCleanTree, writeFixture, runChecks } = helpers;
  let ok = true;

  // Pass case: allowed callers for undoOwnerRuleChange and store internals (inside store/ & tests)
  const passDir = makeCleanTree(tempRoot, 'a9-rule3-pass');
  writeFixture(
    passDir,
    'packages/olympus/src/gate/undo.ts',
    [
      'export async function undo(store: { undoOwnerRuleChange: () => void }) {',
      '  store.undoOwnerRuleChange();',
      '}',
    ].join('\n') + '\n',
  );
  writeFixture(
    passDir,
    'packages/memory-core/src/store/index.ts',
    [
      "import { openDatabase } from './driver.ts';",
      "import { runMigrations } from './migrate.ts';",
      "import { createVectors } from './vectors.ts';",
      'export const openStore = () => ({ openDatabase, runMigrations, createVectors });',
    ].join('\n') + '\n',
  );
  writeFixture(
    passDir,
    'packages/memory-core/test/store/raw-bytes.test.ts',
    [
      "import { openDatabase } from '../../src/store/driver.ts';",
      "import { runMigrations } from '../../src/store/migrate.ts';",
      "import { createVectors } from '../../src/store/vectors.ts';",
      'export const refs = [openDatabase, runMigrations, createVectors];',
    ].join('\n') + '\n',
  );
  writeFixture(
    passDir,
    'packages/olympus/src/engine/main.ts',
    [
      "import { openStore } from '@olympus/memory-core/store';",
      'export const boot = openStore;',
    ].join('\n') + '\n',
  );

  const passReport = runChecks({ rootDir: passDir });
  if (passReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rule 3 — A9 undoOwnerRuleChange in gate + store internals in store/' +
        ' and tests]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 3 — A9 pass case]: unexpected breaches:',
      passReport.breaches,
    );
  }

  // Must-catch 1: undoOwnerRuleChange outside gate/migrator
  const undoDir = makeCleanTree(tempRoot, 'a9-rule3-undo-catch');
  writeFixture(
    undoDir,
    'packages/olympus/src/engine/bad-undo.ts',
    [
      'export async function badUndo(store: { undoOwnerRuleChange: () => void }) {',
      '  store.undoOwnerRuleChange();',
      '}',
    ].join('\n') + '\n',
  );
  writeFixture(
    undoDir,
    'packages/olympus/src/privacy/bad-undo.ts',
    [
      'export async function badPrivacyUndo(store: { undoOwnerRuleChange: () => void }) {',
      '  store.undoOwnerRuleChange();',
      '}',
    ].join('\n') + '\n',
  );
  const undoReport = runChecks({ rootDir: undoDir });
  const undoMatched = undoReport.breaches.filter(
    (b) => b.rule === 3 && b.reason.includes('undoOwnerRuleChange'),
  );
  if (undoMatched.length >= 2) {
    const first = undoMatched[0]!;
    const detail = `rule ${first.rule}: ${first.path}:${first.line}: ${first.reason}`;
    console.log(
      'SELF-TEST PASS [rule 3 — A9 undoOwnerRuleChange outside gate/migrator]: ' +
        `caught ${undoMatched.length} breach(es), e.g. ${detail}`,
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 3 — A9 undoOwnerRuleChange]: ' +
        `expected >= 2 breaches, got ${undoMatched.length}`,
      undoReport.breaches,
    );
  }

  // Must-catch 2: store/driver.ts, store/migrate.ts, store/vectors.ts outside store/ (non-tests)
  const internalsDir = makeCleanTree(tempRoot, 'a9-rule3-internals-catch');
  writeFixture(
    internalsDir,
    'packages/memory-core/src/verbs/bad-vec.ts',
    [
      "import { createVectors } from '../store/vectors.ts';",
      'export const v = createVectors;',
    ].join('\n') + '\n',
  );
  writeFixture(
    internalsDir,
    'packages/memory-core/src/index.ts',
    "export { openDatabase } from './store/driver.ts';\n",
  );
  writeFixture(
    internalsDir,
    'packages/olympus/src/engine/bad-mig.ts',
    [
      "import { runMigrations } from '../../../memory-core/src/store/migrate.ts';",
      'export const m = runMigrations;',
    ].join('\n') + '\n',
  );
  writeFixture(
    internalsDir,
    'packages/memory-core/conformance/bad-driver.ts',
    [
      "import { openDatabase } from '../src/store/driver.ts';",
      'export const d = openDatabase;',
    ].join('\n') + '\n',
  );
  const internalsReport = runChecks({ rootDir: internalsDir });
  const internalsMatched = internalsReport.breaches.filter(
    (b) => b.rule === 3 && b.reason.includes('imports store internal'),
  );
  if (internalsMatched.length >= 4) {
    const first = internalsMatched[0]!;
    const detail = `rule ${first.rule}: ${first.path}:${first.line}: ${first.reason}`;
    console.log(
      'SELF-TEST PASS [rule 3 — A9 store/driver.ts, store/migrate.ts, store/vectors.ts ' +
        `outside store/]: caught ${internalsMatched.length} breach(es), e.g. ${detail}`,
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 3 — A9 store internals]: ' +
        `expected >= 4 breaches, got ${internalsMatched.length}`,
      internalsReport.breaches,
    );
  }

  return ok;
}
