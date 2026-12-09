// Amendment 11 self-test cases for v2/scripts/check-boundaries.ts:
// - Composition root `packages/olympus/src/engine/main.ts` (and only that file in product code)
//   may value-import side packages (rule 2) and the store's factory (rule 3).
// - Any other file under `packages/olympus/src/` doing either fails.
// - `packages/olympus/src/engine/main.ts` still cannot import store internals (`store/driver.ts`, etc.).

import type { SelfTestHelpers } from './check-boundaries-selftest-a9.ts';

export function runAmendment11SelfTests(helpers: SelfTestHelpers): boolean {
  const { tempRoot, makeCleanTree, writeFixture, runChecks } = helpers;
  let ok = true;

  // Pass case: composition root value-imports side packages & store factory; type-only and unit tests pass
  const passDir = makeCleanTree(tempRoot, 'a11-composition-root-pass');
  writeFixture(
    passDir,
    'packages/olympus/src/engine/main.ts',
    [
      "import { createModelRouter } from '@olympus/models';",
      "import { createExtractor } from '@olympus/extract';",
      "import { startLifecycle } from '../../../lifecycle/src/index.ts';",
      "import { openStore } from '@olympus/memory-core/store';",
      'export async function boot() {',
      "  const dynStore = await import('@olympus/memory-core/store');",
      '  return { createModelRouter, createExtractor, startLifecycle, openStore, dynStore };',
      '}',
    ].join('\n') + '\n',
  );
  writeFixture(
    passDir,
    'packages/olympus/src/engine/types-only.ts',
    [
      "import type { ModelRouter } from '@olympus/models';",
      "import type { Store } from '@olympus/memory-core/store';",
      'export type Wiring = { readonly models: ModelRouter; readonly store: Store };',
    ].join('\n') + '\n',
  );
  writeFixture(
    passDir,
    'packages/olympus/test/store-allowed.test.ts',
    [
      "import { openStore } from '@olympus/memory-core/store';",
      'export const open = openStore;',
    ].join('\n') + '\n',
  );

  const passReport = runChecks({ rootDir: passDir });
  if (passReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rules 2 & 3 — A11 composition root main.ts value-imports side packages and store factory]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rules 2 & 3 — A11 composition root pass case]: unexpected breaches:',
      passReport.breaches,
    );
  }

  // Must-catch 1: other files under packages/olympus/src/ value-importing side packages (rule 2)
  const sideCatchDir = makeCleanTree(tempRoot, 'a11-rule2-side-catch');
  writeFixture(
    sideCatchDir,
    'packages/olympus/src/engine/daemon.ts',
    "import { createModelRouter } from '@olympus/models';\nexport const m = createModelRouter;\n",
  );
  writeFixture(
    sideCatchDir,
    'packages/olympus/src/gate/bad-side.ts',
    "import { createExtractor } from '@olympus/extract';\nexport const e = createExtractor;\n",
  );
  writeFixture(
    sideCatchDir,
    'packages/olympus/src/engine/bad-dyn.ts',
    "export const load = () => import('@olympus/lifecycle');\n",
  );
  writeFixture(
    sideCatchDir,
    'packages/olympus/src/engine/bad-rel.ts',
    "import { ok } from '../../../models/src/index.ts';\nexport { ok };\n",
  );

  const sideReport = runChecks({ rootDir: sideCatchDir });
  const sideMatched = sideReport.breaches.filter(
    (b) => b.rule === 2 && b.reason.includes('value-imports side package'),
  );
  if (sideMatched.length >= 4) {
    const first = sideMatched[0]!;
    const detail = `rule ${first.rule}: ${first.path}:${first.line}: ${first.reason}`;
    console.log(
      `SELF-TEST PASS [rule 2 — A11 non-main olympus/src/ value-imports side package]: caught ${sideMatched.length} breach(es), e.g. ${detail}`,
    );
  } else {
    ok = false;
    console.error(
      `SELF-TEST FAIL [rule 2 — A11 side package outside main.ts]: expected >= 4 breaches, got ${sideMatched.length}`,
      sideReport.breaches,
    );
  }

  // Must-catch 2: other files under packages/olympus/src/ (and non-store memory-core) value-importing store factory (rule 3)
  const storeCatchDir = makeCleanTree(tempRoot, 'a11-rule3-store-factory-catch');
  writeFixture(
    storeCatchDir,
    'packages/olympus/src/engine/boot.ts',
    "import { openStore } from '@olympus/memory-core/store';\nexport const boot = openStore;\n",
  );
  writeFixture(
    storeCatchDir,
    'packages/olympus/src/engine/daemon.ts',
    "export const load = () => import('@olympus/memory-core/store');\n",
  );
  writeFixture(
    storeCatchDir,
    'packages/olympus/src/gate/bad-store.ts',
    "import { openStore } from '../../../memory-core/src/store/index.ts';\nexport const s = openStore;\n",
  );
  writeFixture(
    storeCatchDir,
    'packages/olympus/src/privacy/bad-store.ts',
    "import { openStore } from '../../../memory-core/src/store';\nexport const s = openStore;\n",
  );
  writeFixture(
    storeCatchDir,
    'packages/memory-core/src/verbs/bad-store.ts',
    "import { openStore } from '../store/index.ts';\nexport const s = openStore;\n",
  );

  const storeReport = runChecks({ rootDir: storeCatchDir });
  const storeMatched = storeReport.breaches.filter(
    (b) => b.rule === 3 && b.reason.includes('value-imports store factory'),
  );
  if (storeMatched.length >= 5) {
    const first = storeMatched[0]!;
    const detail = `rule ${first.rule}: ${first.path}:${first.line}: ${first.reason}`;
    console.log(
      `SELF-TEST PASS [rule 3 — A11 non-main value-imports store factory]: caught ${storeMatched.length} breach(es), e.g. ${detail}`,
    );
  } else {
    ok = false;
    console.error(
      `SELF-TEST FAIL [rule 3 — A11 store factory outside main.ts]: expected >= 5 breaches, got ${storeMatched.length}`,
      storeReport.breaches,
    );
  }

  // Must-catch 3: even engine/main.ts still cannot import store internals (store/driver.ts, etc.)
  const mainInternalDir = makeCleanTree(tempRoot, 'a11-rule3-main-internal-catch');
  writeFixture(
    mainInternalDir,
    'packages/olympus/src/engine/main.ts',
    "import { openDatabase } from '../../../memory-core/src/store/driver.ts';\nexport const db = openDatabase;\n",
  );
  const mainInternalReport = runChecks({ rootDir: mainInternalDir });
  const mainInternalMatched = mainInternalReport.breaches.filter(
    (b) => b.rule === 3 && b.reason.includes('imports store internal'),
  );
  if (mainInternalMatched.length >= 1) {
    const first = mainInternalMatched[0]!;
    const detail = `rule ${first.rule}: ${first.path}:${first.line}: ${first.reason}`;
    console.log(
      `SELF-TEST PASS [rule 3 — A11 main.ts still barred from store internals]: caught ${mainInternalMatched.length} breach(es), e.g. ${detail}`,
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 3 — A11 main.ts store internal]: expected >= 1 breach',
      mainInternalReport.breaches,
    );
  }

  return ok;
}
