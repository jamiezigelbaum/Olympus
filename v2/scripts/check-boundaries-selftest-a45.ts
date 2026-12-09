// Amendment 45 self-test cases for v2/scripts/check-boundaries.ts:
// - The migrator's entry (tools/migrate-v1/src/main.ts) may value-import the store factory; another
//   migrator file that does still fails rule 3.
// - tools/migrate-v1/src/write/v1-vector-facts.ts may name a model or provider (rule 5); the same
//   name one file over still fails.

import type { SelfTestHelpers } from './check-boundaries-selftest-a9.ts';

const FACTORY_IMPORT =
  "import { openStore } from '@olympus/memory-core/store';\nexport const open = openStore;\n";
const PROVIDER_FILE = 'export const url = "https://api.acme-inference.example/v1";\n';
const NAMED = 'export const host = "https://api.acme-inference.example/chat";\n';

export function runAmendment45SelfTests(helpers: SelfTestHelpers): boolean {
  const { tempRoot, makeCleanTree, writeFixture, runChecks } = helpers;
  let ok = true;
  const report = (pass: boolean, label: string, detail: unknown): void => {
    if (pass) console.log(`SELF-TEST PASS [A45 — ${label}]`);
    else {
      ok = false;
      console.error(`SELF-TEST FAIL [A45 — ${label}]:`, detail);
    }
  };

  const passDir = makeCleanTree(tempRoot, 'a45-pass');
  writeFixture(passDir, 'tools/migrate-v1/src/main.ts', FACTORY_IMPORT);
  writeFixture(passDir, 'packages/models/src/providers/acme-inference.ts', PROVIDER_FILE);
  writeFixture(passDir, 'tools/migrate-v1/src/write/v1-vector-facts.ts', NAMED);
  const passReport = runChecks({ rootDir: passDir });
  report(
    passReport.breaches.length === 0,
    'migrator entry imports the store factory; v1-vector-facts names a provider',
    passReport.breaches,
  );

  const failDir = makeCleanTree(tempRoot, 'a45-fail');
  writeFixture(failDir, 'tools/migrate-v1/src/write/writer.ts', FACTORY_IMPORT);
  writeFixture(failDir, 'packages/models/src/providers/acme-inference.ts', PROVIDER_FILE);
  writeFixture(failDir, 'tools/migrate-v1/src/write/v1-vector-other.ts', NAMED);
  const failReport = runChecks({ rootDir: failDir });
  const factory = failReport.breaches.filter(
    (b) => b.rule === 3 && b.path === 'tools/migrate-v1/src/write/writer.ts',
  );
  const named = failReport.breaches.filter(
    (b) => b.rule === 5 && b.path === 'tools/migrate-v1/src/write/v1-vector-other.ts',
  );
  report(
    factory.length > 0,
    'another migrator file importing the store factory still fails',
    failReport.breaches,
  );
  report(named.length > 0, 'the same name one file over still fails rule 5', failReport.breaches);
  return ok;
}
