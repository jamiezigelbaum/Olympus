import { join } from 'node:path';
import { LEVEL_PRIVATE, LEVEL_SECRET } from '@olympus/memory-core';
import { V1_DOMAINS } from '../../../proving-ground/archive/v1-names.ts';
import { writeV1SecretLocations, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { expect, test, withTempDir } from '../../../testkit.ts';
import {
  resolveV1YieldRow,
  V1_FILE_STATE_TABLE,
  V1_YIELD_TABLE,
} from '../src/read/v1-file-state.ts';
import {
  cases,
  fileYieldRows,
  setFolderMode,
  source,
  writeFiles,
  type FileStateInput,
  type Paths,
} from './file-state-fixtures.ts';
import {
  ACCOUNT,
  BODY,
  locationRow,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
} from './reader-door-fixtures.ts';

const yieldInputs = [
  { id: 'yield-location-only', hasStoreRow: false, isSecret: true, isDeleted: false },
  { id: 'yield-secret-live', hasStoreRow: true, isSecret: true, isDeleted: false },
  { id: 'yield-secret-deleted', hasStoreRow: true, isSecret: true, isDeleted: true },
  { id: 'yield-deleted', hasStoreRow: true, isSecret: false, isDeleted: true },
  { id: 'yield-live', hasStoreRow: true, isSecret: false, isDeleted: false },
] as const;

function writeYieldInputs(
  paths: Paths,
  moreFiles: readonly FileStateInput[] = [],
  selected: readonly (typeof yieldInputs)[number][] = yieldInputs,
) {
  const inputs = selected.filter(({ hasStoreRow }) => hasStoreRow);
  writeFiles(paths, [
    ...inputs.map(({ id, isSecret, isDeleted }) => ({
      id,
      body: BODY,
      secret: isSecret,
      deleted: isDeleted,
    })),
    ...moreFiles,
  ]);
  const stem = storeStem(paths.root, V1_DOMAINS.internal, source);
  writeV1SecretLocations(`${stem}.secret-locations.sqlite`, {
    secret_locations: selected
      .filter(({ hasStoreRow }) => !hasStoreRow)
      .map(({ id }) => locationRow({ id, provider: 'dropbox' }, 0)),
  });
}

// The sixth-step fields are optional at the red head so this compiles
// against the existing table and fails at the relevant assertions.
type YieldFlags = {
  carryText?: boolean;
  carryChunks?: boolean;
  carryExtractError?: boolean;
  carryRejudge?: boolean;
  count?: string;
};

function reportFileCounts(snapshot: ReturnType<typeof readFixture>) {
  return (snapshot.report as { fileYieldCounts?: Record<string, number> }).fileYieldCounts;
}

test('Yield table: the five reachable file inputs each have a row that decides every yielded field', () =>
  withTempDir('l8-yield-table-', (dir) => {
    const paths = makePaths(dir);
    writeYieldInputs(paths, [{ id: 'yield-live-error', failedExtract: true }]);
    // Absence of a ledger decision makes this otherwise-live file pending re-judgment.
    const pending = { id: 'yield-live-pending', provider: 'dropbox' };
    const stem = storeStem(paths.root, V1_DOMAINS.internal, source);
    writeV1Store(`${stem}.sqlite`, storeRows(pending, BODY, 10));

    const snapshot = readFixture(paths);
    const output = [...snapshot.batches()];
    const byId = new Map(
      output.flatMap((envelope) =>
        envelope.batch.items.map(
          (item, index) =>
            [
              item.external_id,
              { item, envelope, settlement: envelope.settlements[index]! },
            ] as const,
        ),
      ),
    );
    const deletedSecret = byId.get('yield-secret-deleted')!;
    expect({
      tier: deletedSecret.settlement.tier,
      tombstone: deletedSecret.settlement.secret_tombstone,
      state: deletedSecret.settlement.file_state_id ?? null,
    }).toEqual({ tier: LEVEL_SECRET, tombstone: true, state: null });

    const violations: unknown[] = [];
    const plantedRows = yieldInputs.map((input) => ({ input, row: resolveV1YieldRow(input) }));
    for (const row of V1_YIELD_TABLE) {
      const flags = row as typeof row & YieldFlags;
      const matching = plantedRows.filter((plant) => plant.row === row);
      if (matching.length !== 1)
        violations.push({ row: row.kind, planted: matching.map(({ input }) => input.id) });
      for (const { input } of matching) {
        const { item, settlement, envelope } = byId.get(input.id)!;
        const actualKind = settlement.secret_tombstone ? 'secret_tombstone' : `${item.status}_item`;
        const identities = new Map([
          ['external_id', item.external_id],
          ['part', item.part],
          ['account_external_id', envelope.account_external_id],
          ['file_state_id', settlement.file_state_id],
        ]);
        const expectedIds = new Map([
          ['external_id', input.id],
          ['part', 'files'],
          ['account_external_id', ACCOUNT],
          ['file_state_id', 'ready_with_text'],
        ]);
        const actual = {
          listedIn: input.hasStoreRow ? 'store' : 'secret_locations',
          yields: actualKind,
          tier: settlement.tier,
          carriesState: settlement.file_state_id != null,
          hasText: item.body_text != null,
          text: item.body_text ?? null,
          hasChunks: settlement.chunks.length > 0,
          chunkText: settlement.chunks.map(({ text }) => text),
          hasError: settlement.extract_error != null,
          rejudge: settlement.rejudge_pending,
          extractStatus: settlement.extract_status,
          identityIds: row.ids.map((id) => [id, identities.get(id)]),
          completeIdentity: ['external_id', 'part', 'account_external_id'].every((id) =>
            row.ids.includes(id),
          ),
          unknownIds: row.ids.filter((id) => !expectedIds.has(id)),
          settlementId: settlement.external_id,
          envelopePart: envelope.part,
          hasCount:
            flags.count !== undefined &&
            Object.hasOwn(reportFileCounts(snapshot) ?? {}, flags.count),
        };
        const expected = {
          listedIn: row.listedIn,
          yields: row.yields,
          tier:
            row.levelRule === 'secret'
              ? LEVEL_SECRET
              : input.isSecret
                ? LEVEL_SECRET
                : LEVEL_PRIVATE,
          carriesState: row.carryFileStateId,
          hasText: flags.carryText,
          text: flags.carryText ? BODY : null,
          hasChunks: flags.carryChunks,
          chunkText: flags.carryChunks ? [BODY] : [],
          // Ready text and a settled ledger exercise the normal version of every row.
          hasError: false,
          rejudge: false,
          extractStatus: flags.carryText ? 'ready' : 'skipped',
          identityIds: row.ids.map((id) => [id, expectedIds.get(id)]),
          completeIdentity: true,
          unknownIds: [],
          settlementId: input.id,
          envelopePart: 'files',
          hasCount: true,
        };
        if (JSON.stringify(actual) !== JSON.stringify(expected)) {
          violations.push({ input: input.id, actual, expected });
        }
        if (input.id === 'yield-live') {
          const failed = byId.get('yield-live-error')!.settlement;
          const unsettled = byId.get(pending.id)!.settlement;
          if (
            flags.carryExtractError !== (failed.extract_error === 'fixture-read-error') ||
            flags.carryRejudge !== unsettled.rejudge_pending
          ) {
            violations.push({
              row: row.kind,
              error: failed.extract_error,
              pending: unsettled.rejudge_pending,
            });
          }
        } else if (flags.carryExtractError !== false || flags.carryRejudge !== false) {
          violations.push({ row: row.kind, problem: 'row allows error or re-judge' });
        }
      }
    }
    expect(new Set(plantedRows.map(({ row }) => row)).size).toBe(yieldInputs.length);
    expect(violations).toEqual([]);
  }));

test('Yield accounting: generated file archives partition into yield counts and nine live file states', () =>
  withTempDir('l8-yield-accounting-', (dir) => {
    const singletonCounts = yieldInputs.map((input) => {
      const paths = makePaths(join(dir, input.id));
      writeYieldInputs(paths, [], [input]);
      const snapshot = readFixture(paths);
      expect(
        [...snapshot.batches()].flatMap(({ batch }) =>
          batch.items.map(({ external_id }) => external_id),
        ),
      ).toEqual([input.id]);
      const row = resolveV1YieldRow(input) as YieldFlags;
      return {
        id: input.id,
        rowCount: row.count,
        populated: Object.entries(reportFileCounts(snapshot) ?? {}).filter(
          ([, count]) => count !== 0,
        ),
      };
    });
    const results = [];
    for (const copies of [0, 1, 2]) {
      const paths = makePaths(join(dir, String(copies)));
      setFolderMode(paths);
      const extras = Array.from({ length: copies }, (_, copy) =>
        cases.flatMap((row, index) =>
          [false, true].map((secret) => ({
            ...row,
            id: `generated-${copy}-${secret}-${row.id}`,
            state: fileYieldRows[index]!,
            secret,
          })),
        ),
      ).flat();
      writeYieldInputs(paths, extras);
      const snapshot = readFixture(paths);
      const output = [...snapshot.batches()].flatMap(({ batch, settlements }) =>
        batch.items.map((item, index) => ({
          id: item.external_id,
          state: settlements[index]!.file_state_id,
        })),
      );
      const expectedState = new Map<string, string>([
        ['yield-live', 'ready_with_text'],
        ['yield-secret-live', 'ready_with_text'],
        ...extras.map(({ id, state }) => [id, state] as const),
      ]);
      expect(output.map(({ id }) => id).sort()).toEqual(
        [...yieldInputs.map(({ id }) => id), ...extras.map(({ id }) => id)].sort(),
      );
      const expectedCountByRow = new Map<string, number>();
      for (const input of [
        ...yieldInputs,
        ...extras.map(({ secret }) => ({ hasStoreRow: true, isDeleted: false, isSecret: secret })),
      ]) {
        const row = resolveV1YieldRow(input) as ReturnType<typeof resolveV1YieldRow> & YieldFlags;
        if (row.count)
          expectedCountByRow.set(row.count, (expectedCountByRow.get(row.count) ?? 0) + 1);
      }
      const ordinaryDeleted = resolveV1YieldRow(yieldInputs[3]) as YieldFlags;
      const live = resolveV1YieldRow(yieldInputs[4]) as YieldFlags;
      const liveSecret = resolveV1YieldRow(yieldInputs[1]) as YieldFlags;
      const secretDeleted = resolveV1YieldRow(yieldInputs[2]) as YieldFlags;
      const counts = reportFileCounts(snapshot) ?? {};
      results.push({
        copies,
        counted: Object.values(counts).reduce((total, count) => total + count, 0),
        yielded: output.length,
        byRow: Object.entries(counts)
          .filter(([, count]) => count !== 0)
          .sort(),
        expectedByRow: [...expectedCountByRow].sort(),
        secretCountedAsDeleted:
          !!ordinaryDeleted.count &&
          secretDeleted.count === ordinaryDeleted.count &&
          ordinaryDeleted.count !== live.count &&
          ordinaryDeleted.count !== liveSecret.count,
        stateMismatches: output.filter(
          ({ id, state }) => (state ?? null) !== (expectedState.get(id) ?? null),
        ),
        byState: Object.fromEntries(
          Object.entries(snapshot.report.fileStateCounts).map(([id, value]) => [id, value.count]),
        ),
        expectedByState: Object.fromEntries(
          V1_FILE_STATE_TABLE.map(({ id }) => [
            id,
            [...expectedState.values()].filter((state) => state === id).length,
          ]),
        ),
        carryingFileState: [...expectedState].length,
        stateSum: Object.values(snapshot.report.fileStateCounts).reduce(
          (total, { count }) => total + count,
          0,
        ),
        carryingRowsCount: [
          ...new Set(
            V1_YIELD_TABLE.filter((row) => row.carryFileStateId).map(
              (row) => (row as YieldFlags).count,
            ),
          ),
        ].reduce((total, count) => total + (count ? (counts[count] ?? 0) : 0), 0),
      });
    }
    const casesObserved = {
      singletons: singletonCounts.map(({ id, populated }) => ({ id, populated })),
      generated: results.map(
        ({
          copies,
          counted,
          byRow,
          secretCountedAsDeleted,
          stateMismatches,
          byState,
          stateSum,
          carryingRowsCount,
        }) => ({
          copies,
          counted,
          byRow,
          secretCountedAsDeleted,
          stateMismatches,
          byState,
          stateSum,
          carryingRowsCount,
        }),
      ),
    };
    expect(casesObserved).toEqual({
      singletons: singletonCounts.map(({ id, rowCount }) => ({ id, populated: [[rowCount, 1]] })),
      generated: results.map(
        ({ copies, yielded, expectedByRow, expectedByState, carryingFileState }) => ({
          copies,
          counted: yielded,
          byRow: expectedByRow,
          secretCountedAsDeleted: true,
          stateMismatches: [],
          byState: expectedByState,
          stateSum: carryingFileState,
          carryingRowsCount: carryingFileState,
        }),
      ),
    });
  }));
