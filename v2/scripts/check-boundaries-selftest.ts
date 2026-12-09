// Self-test suite for v2/scripts/check-boundaries.ts.
// Verifies clean tree passes, every rule catches its planted breaches (including all freeze review E/H/I
// and Codex audit AST edge cases), and safe expressions / allowed callers pass cleanly.

import { tmpdir } from 'node:os';
import { openOwnedDir } from '../packages/memory-core/src/owned-dir.ts';
import { makeCleanTree, runMustCatchCases, writeFixture } from './boundaries/selftest-fixtures.ts';
import { runPassSelfTests } from './boundaries/selftest-pass.ts';
import { RULES_1_3_MUST_CATCH } from './boundaries/selftest-rules-1-3.ts';
import { RULES_4_10_MUST_CATCH } from './boundaries/selftest-rules-4-10.ts';
import { runAmendment9SelfTests } from './check-boundaries-selftest-a9.ts';
import { runAmendment11SelfTests } from './check-boundaries-selftest-a11.ts';
import { runAmendment16SelfTests } from './check-boundaries-selftest-a16.ts';
import { runAmendment45SelfTests } from './check-boundaries-selftest-a45.ts';
import type { CheckOptions, CheckReport } from './check-boundaries.ts';

function runAmendment27SelfTests(
  tempRoot: string,
  runChecks: (options: CheckOptions) => CheckReport,
): boolean {
  let ok = true;

  // 1. Pass: listed single-file removal, owned-dir.ts unlink/rmdir, and test/conformance removals pass.
  const passDir = makeCleanTree(tempRoot, 'a27-rule11-pass');
  writeFixture(
    passDir,
    'scripts/removal-allowlist.json',
    JSON.stringify(
      [
        {
          file: 'packages/olympus/src/engine/listed-ok.ts',
          call: 'unlinkSync',
          reason: 'Removes the single temp file created in this function.',
        },
      ],
      null,
      2,
    ) + '\n',
  );
  writeFixture(
    passDir,
    'packages/olympus/src/engine/listed-ok.ts',
    "import { unlinkSync } from 'node:fs';\nexport function drop(p: string) { unlinkSync(p); }\n",
  );
  writeFixture(
    passDir,
    'packages/memory-core/src/owned-dir.ts',
    "import { rmdirSync, unlinkSync } from 'node:fs';\nexport function clean(f: string, d: string) { unlinkSync(f); rmdirSync(d); }\n",
  );
  writeFixture(
    passDir,
    'packages/olympus/test/removal-ok.test.ts',
    [
      "import { execSync, spawnSync } from 'node:child_process';",
      "import { rmSync, rmdirSync, unlinkSync } from 'node:fs';",
      "import { rm, rmdir, unlink } from 'node:fs/promises';",
      'export async function testCleanup(p: string) {',
      '  rmSync(p, { recursive: true, force: true });',
      '  await rm(p, { recursive: true });',
      '  rmdirSync(p);',
      '  await rmdir(p);',
      '  unlinkSync(p);',
      '  await unlink(p);',
      "  spawnSync('rm', ['-rf', p]);",
      "  execSync('rm -rf /tmp/fixture');",
      '}',
    ].join('\n') + '\n',
  );
  writeFixture(
    passDir,
    'packages/memory-core/conformance/removal-ok.ts',
    "import { rmdir } from 'node:fs/promises';\nexport async function drop(p: string) { await rmdir(p); }\n",
  );
  const passReport = runChecks({ rootDir: passDir });
  if (passReport.breaches.length === 0) {
    console.log(
      'SELF-TEST PASS [rule 11 — A27 listed single-file removal, owned-dir.ts, and test/conformance pass]: 0 breaches',
    );
  } else {
    ok = false;
    console.error(
      'SELF-TEST FAIL [rule 11 — A27 pass case]: unexpected breaches:',
      passReport.breaches,
    );
  }

  // 2. Must-catch: removal planted in a product file fails (direct, aliased, and external rm program).
  const prodFailDir = makeCleanTree(tempRoot, 'a27-rule11-prod-catch');
  writeFixture(
    prodFailDir,
    'packages/olympus/src/engine/bad-removal.ts',
    [
      "import { execSync, spawnSync } from 'node:child_process';",
      "import { rmSync, rmdirSync, unlinkSync as dropFile } from 'node:fs';",
      "import { rm, rmdir, unlink } from 'node:fs/promises';",
      'export async function bad(p: string) {',
      '  rmSync(p);',
      '  await rm(p);',
      '  rmdirSync(p);',
      '  await rmdir(p);',
      '  dropFile(p);',
      '  await unlink(p);',
      "  spawnSync('rm', ['-rf', p]);",
      "  execSync('rm -rf /tmp/foo');",
      '}',
    ].join('\n') + '\n',
  );
  const prodReport = runChecks({ rootDir: prodFailDir });
  const prodRule11 = prodReport.breaches.filter(
    (b) => b.rule === 11 && b.path === 'packages/olympus/src/engine/bad-removal.ts',
  );
  if (prodRule11.length === 8) {
    const first = prodRule11[0]!;
    console.log(
      `SELF-TEST PASS [rule 11 — A27 product removals and rm spawns caught]: caught ${prodRule11.length} breach(es), e.g. rule ${first.rule}: ${first.path}:${first.line}: ${first.reason}`,
    );
  } else {
    ok = false;
    console.error(
      `SELF-TEST FAIL [rule 11 — A27 product catch]: expected 8 rule 11 breaches, got ${prodRule11.length}:`,
      prodReport.breaches,
    );
  }

  // 2b. Must-catch: Bun's own file removal, direct and through a name, in a product file; the
  // same calls in a test file pass (lead, 9 Dec 08:29Z).
  const bunDelDir = makeCleanTree(tempRoot, 'a27-rule11-bun-file-delete');
  const bunDelSource =
    [
      'export async function bad(p: string) {',
      '  await Bun.file(p).delete();',
      '  const f = Bun.file(p);',
      '  await f.delete();',
      '}',
    ].join('\n') + '\n';
  writeFixture(bunDelDir, 'packages/olympus/src/engine/bad-bun-delete.ts', bunDelSource);
  writeFixture(bunDelDir, 'packages/olympus/test/bun-delete.test.ts', bunDelSource);
  const bunDelReport = runChecks({ rootDir: bunDelDir });
  const bunDelRule11 = bunDelReport.breaches.filter((b) => b.rule === 11);
  if (
    bunDelRule11.length === 2 &&
    bunDelRule11.every((b) => b.path === 'packages/olympus/src/engine/bad-bun-delete.ts')
  ) {
    console.log(
      `SELF-TEST PASS [rule 11 — Bun.file().delete() caught in product, passes in tests]: caught 2 breach(es), e.g. ${bunDelRule11[0]!.path}:${bunDelRule11[0]!.line}: ${bunDelRule11[0]!.reason}`,
    );
  } else {
    ok = false;
    console.error(
      `SELF-TEST FAIL [rule 11 — Bun.file().delete()]: expected 2 product breaches, got ${bunDelRule11.length}:`,
      bunDelReport.breaches,
    );
  }

  // 3. Must-catch: recursive planted in a listed file still fails (cannot be listed).
  const recFailDir = makeCleanTree(tempRoot, 'a27-rule11-recursive-listed-catch');
  writeFixture(
    recFailDir,
    'scripts/removal-allowlist.json',
    JSON.stringify(
      [
        {
          file: 'packages/olympus/src/engine/listed-rec.ts',
          call: 'rmSync',
          reason: 'Listed for single-file removal only.',
        },
      ],
      null,
      2,
    ) + '\n',
  );
  writeFixture(
    recFailDir,
    'packages/olympus/src/engine/listed-rec.ts',
    [
      "import { rmSync } from 'node:fs';",
      'export function bad(p: string) {',
      '  rmSync(p, { recursive: true });',
      '  const opts = { recursive: true };',
      '  rmSync(p, opts);',
      '}',
    ].join('\n') + '\n',
  );
  const recReport = runChecks({ rootDir: recFailDir });
  const recRule11 = recReport.breaches.filter(
    (b) => b.rule === 11 && b.path === 'packages/olympus/src/engine/listed-rec.ts',
  );
  if (recRule11.length === 2) {
    const first = recRule11[0]!;
    console.log(
      `SELF-TEST PASS [rule 11 — A27 recursive planted in listed file caught]: caught ${recRule11.length} breach(es), e.g. rule ${first.rule}: ${first.path}:${first.line}: ${first.reason}`,
    );
  } else {
    ok = false;
    console.error(
      `SELF-TEST FAIL [rule 11 — A27 recursive in listed file]: expected 2 rule 11 breaches, got ${recRule11.length}:`,
      recReport.breaches,
    );
  }

  return ok;
}

export function runBoundarySelfTest(runChecks: (options: CheckOptions) => CheckReport): boolean {
  const owned = openOwnedDir({
    parent: tmpdir(),
    name: 'olympus-boundaries-selftest',
    owner: '@olympus/check-boundaries-selftest',
  });
  const tempRoot = owned.makeLeaf('run');
  let ok = true;

  try {
    if (!runPassSelfTests(tempRoot, runChecks)) {
      ok = false;
    }

    const mustCatch = [...RULES_1_3_MUST_CATCH, ...RULES_4_10_MUST_CATCH];
    if (!runMustCatchCases(tempRoot, mustCatch, runChecks)) {
      ok = false;
    }

    if (!runAmendment9SelfTests({ tempRoot, makeCleanTree, writeFixture, runChecks })) {
      ok = false;
    }

    if (!runAmendment11SelfTests({ tempRoot, makeCleanTree, writeFixture, runChecks })) {
      ok = false;
    }

    if (!runAmendment16SelfTests({ tempRoot, makeCleanTree, writeFixture, runChecks })) {
      ok = false;
    }

    if (!runAmendment27SelfTests(tempRoot, runChecks)) {
      ok = false;
    }

    if (!runAmendment45SelfTests({ tempRoot, makeCleanTree, writeFixture, runChecks })) {
      ok = false;
    }
  } finally {
    owned.removeLeafTree(tempRoot);
  }

  return ok;
}
