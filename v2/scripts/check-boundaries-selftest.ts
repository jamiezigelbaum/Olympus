// Self-test suite for v2/scripts/check-boundaries.ts.
// Verifies clean tree passes, every rule catches its planted breaches (including all freeze review E/H/I
// and Codex audit AST edge cases), and safe expressions / allowed callers pass cleanly.

import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { makeCleanTree, runMustCatchCases, writeFixture } from './boundaries/selftest-fixtures.ts';
import { runPassSelfTests } from './boundaries/selftest-pass.ts';
import { RULES_1_3_MUST_CATCH } from './boundaries/selftest-rules-1-3.ts';
import { RULES_4_10_MUST_CATCH } from './boundaries/selftest-rules-4-10.ts';
import { runAmendment9SelfTests } from './check-boundaries-selftest-a9.ts';
import { runAmendment11SelfTests } from './check-boundaries-selftest-a11.ts';
import { runAmendment16SelfTests } from './check-boundaries-selftest-a16.ts';
import type { CheckOptions, CheckReport } from './check-boundaries.ts';

const TEMP_PREFIX = 'olympus-boundaries-selftest-';
const TEMP_TAG = '.made-by-boundaries-selftest';

// Audit rule 7: remove only the folder this run made. The path must still be the one mkdtemp
// returned, carry the prefix, and hold the tag file written at creation; otherwise leave it.
function removeMadeRoot(tempRoot: string, madeRoot: string): void {
  if (!existsSync(join(tempRoot, TEMP_TAG))) return;
  if (realpathSync(tempRoot) !== madeRoot) return;
  if (!basename(madeRoot).startsWith(TEMP_PREFIX)) return;
  rmSync(madeRoot, { recursive: true, force: true });
}

export function runBoundarySelfTest(runChecks: (options: CheckOptions) => CheckReport): boolean {
  const tempRoot = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  const madeRoot = realpathSync(tempRoot);
  writeFileSync(join(tempRoot, TEMP_TAG), madeRoot);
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
  } finally {
    removeMadeRoot(tempRoot, madeRoot);
  }

  return ok;
}
