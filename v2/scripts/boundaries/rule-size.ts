// Rule 8 boundary checks: per-file 400/800 line limits, connector 300/600 line ceilings,
// and per-package src/ line ceilings (Plan 4.1, 4.3).

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  CARRIED_RULE_DATA,
  countPhysicalLines,
  isAuthoredCode,
  isSrcFile,
  isTestOrConformance,
  type AddBreach,
} from './types.ts';

const PACKAGE_CEILINGS: Readonly<Record<string, number>> = {
  // Working ceiling (Amendment 61, 9 Dec 23:39Z): moved before lanes L10, L1 and L11's rounds merge,
  // so no round stops on a number already ruled; final ceilings are Gate 1's, with Jamie.
  'packages/memory-core': 21_500,
  // Working ceiling for Milestone 1, as for the core (Amendment 46 part 6c); final ceilings are
  // Gate 1's, with Jamie.
  'packages/olympus': 15_000,
  'packages/models': 5_000,
  'packages/extract': 2_500,
  'packages/lifecycle': 1_500,
  'packages/dashboard': 6_000,
  'packages/relay-bridge': 3_000,
  // Working ceiling: the measured size at L8's merge (lead 18:08Z); the final one comes from its
  // size review.
  'tools/migrate-v1': 4_783,
  // Working ceiling: the measured size of the grader and the made-up archive after the grader's
  // slimming round (Amendment 55; 6,359 at Amendment 50); final at Gate 1. A package with no src/
  // folder is counted by its non-test .ts files.
  'proving-ground': 6_200,
};

// Milestone 0's code is left out of the proving ground's count until it is removed.
const NO_SRC_COUNT_SKIP = ['proving-ground/m0/'];

const FILE_WARN_LINES = 400;
const FILE_FAIL_LINES = 800;
const CONNECTOR_NOTE_LINES = 300;
const CONNECTOR_FAIL_LINES = 600;

export interface Rule8Tracker {
  checkFile(
    rel: string,
    raw: string,
    owner: string | null,
    warnings: string[],
    add: AddBreach,
  ): void;
  finalize(rootDir: string, add: AddBreach): void;
}

export function createRule8Tracker(): Rule8Tracker {
  const packageSrcLineCounts = new Map<string, number>();
  const connectorSrcLineCounts = new Map<string, number>();
  // Non-test .ts lines per package, used for a package that has no src/ folder (Amendment 50).
  const packageNoSrcLineCounts = new Map<string, number>();

  return {
    checkFile(rel, raw, owner, warnings, add) {
      if (
        owner &&
        !owner.startsWith('connectors/') &&
        /\.(ts|tsx|mts|cts)$/.test(rel) &&
        !isTestOrConformance(rel) &&
        !NO_SRC_COUNT_SKIP.some((prefix) => rel.startsWith(prefix))
      ) {
        packageNoSrcLineCounts.set(
          owner,
          (packageNoSrcLineCounts.get(owner) ?? 0) + countPhysicalLines(raw),
        );
      }
      if (isAuthoredCode(rel)) {
        const lineCount = countPhysicalLines(raw);
        if (CARRIED_RULE_DATA.has(rel)) {
          // Carried rule data: no per-file limit; still counted below.
        } else if (lineCount > FILE_FAIL_LINES) {
          add(
            8,
            rel,
            lineCount,
            `file has ${lineCount} lines (exceeds hard limit of ${FILE_FAIL_LINES})`,
          );
        } else if (lineCount > FILE_WARN_LINES && isSrcFile(rel)) {
          warnings.push(
            `rule 8 (note): ${rel}: ${lineCount} lines (> ${FILE_WARN_LINES}, list for split-or-keep)`,
          );
        }
        if (isSrcFile(rel) && owner) {
          const map = owner.startsWith('connectors/')
            ? connectorSrcLineCounts
            : packageSrcLineCounts;
          map.set(owner, (map.get(owner) ?? 0) + lineCount);
        }
      }
    },

    finalize(rootDir, add) {
      for (const [pkg, ceiling] of Object.entries(PACKAGE_CEILINGS)) {
        if (existsSync(join(rootDir, pkg, 'src'))) {
          const total = packageSrcLineCounts.get(pkg) ?? 0;
          if (total > ceiling)
            add(8, pkg, total, `package src/ has ${total} lines (exceeds ceiling ${ceiling})`);
        } else {
          const total = packageNoSrcLineCounts.get(pkg) ?? 0;
          if (total > ceiling)
            add(
              8,
              pkg,
              total,
              `package (no src/) has ${total} non-test .ts lines (exceeds ceiling ${ceiling})`,
            );
        }
      }
      for (const [conn, total] of connectorSrcLineCounts.entries()) {
        if (total > CONNECTOR_FAIL_LINES) {
          add(
            8,
            conn,
            total,
            `connector src/ has ${total} lines (exceeds ceiling ${CONNECTOR_FAIL_LINES})`,
          );
        } else if (total > CONNECTOR_NOTE_LINES) {
          const hasNotes =
            existsSync(join(rootDir, conn, 'PROVIDER_NOTES.md')) ||
            existsSync(join(rootDir, conn, 'provider-notes.md'));
          if (!hasNotes)
            add(
              8,
              conn,
              total,
              `connector src/ has ${total} lines (> ${CONNECTOR_NOTE_LINES}) without PROVIDER_NOTES.md`,
            );
        }
      }
    },
  };
}
