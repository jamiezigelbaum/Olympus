import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LEVEL_SECURE } from '@olympus/memory-core';
import v1Schemas from '../../../proving-ground/archive/v1-schemas.json' with { type: 'json' };
import type { createV1Reader } from '../src/read/index.ts';
import {
  bufferedItems,
  clearLeaf,
  payloadLeaves,
  plantLeaf,
  resetBuffered,
} from './item-byte-probe.ts';
import { observeReads, type ObservedHandle } from './reader-page-counter.ts';

type Factory = typeof createV1Reader;
type Deps = Parameters<Factory>[0];

export function checkLevelHistory(factory: Factory, deps: Deps, subjectId: string) {
  const root = deps.v1Roots[0]!;
  const snapshot = factory(deps).readDataRoot(root);
  const returned = { tier_items: 0, tier_copies: 0, tier_overrides: 0, items: 0 };
  // Measure item history here. The snapshot also exports manual choices as owner rules.
  const settlements = observeReads(
    (_db, sql, rows) => {
      if (/^\s*SELECT\s+1\b/i.test(sql)) return; // Existence checks return no history payload.
      for (const table of Object.keys(returned) as (keyof typeof returned)[]) {
        if (new RegExp(`\\b(?:FROM|JOIN)\\s+${table}\\b`, 'i').test(sql)) {
          returned[table] += rows.length;
        }
      }
    },
    () => [...snapshot.batches()].flatMap(({ settlements }) => settlements),
  );
  assert.deepEqual(
    settlements.map(({ external_id }) => external_id),
    [subjectId],
  );
  const settlement = settlements[0]!;
  assert.equal(settlement.tier, LEVEL_SECURE, 'retain the strongest override on the last page');

  // Count across calls so LIMIT and pagination cannot hide a full history read.
  // Allow one row per level place, plus the single item cursor row for items.
  const rowBudget = { tier_items: 9, tier_copies: 1, tier_overrides: 1, items: 3 };
  assert.deepEqual(
    Object.entries(returned).filter(
      ([table, count]) => count > rowBudget[table as keyof typeof rowBudget],
    ),
    [],
    'SQLite must reduce history before returning it to the reader',
  );
  const places = settlement.level_records.map(({ place }) => place);
  assert.equal(
    places.length,
    new Set(places).size,
    'the yielded settlement contains one record per level place',
  );
}

export function checkChunkOrder(factory: Factory, deps: Deps, count: number) {
  const root = deps.v1Roots[0]!;
  const seen = new Map<number, number>();
  const chunkReadAfter = new Map<number, number>();
  let itemPageRows = 0;
  resetBuffered();
  (deps.limits as { PUSH_BATCH_MAX_ITEMS: number }).PUSH_BATCH_MAX_ITEMS = 2;
  const output = observeReads(
    (_db, sql, rows) => {
      if (/\bFROM\s+items\b/i.test(sql)) itemPageRows = Math.max(itemPageRows, rows.length);
      if (!/\bFROM\s+chunks\b/i.test(sql)) return;
      for (const row of rows as { item_pk?: number }[]) {
        if (row.item_pk === undefined) continue;
        seen.set(row.item_pk, (seen.get(row.item_pk) ?? 0) + 1);
        if (!chunkReadAfter.has(row.item_pk)) chunkReadAfter.set(row.item_pk, bufferedItems);
      }
    },
    () => [...factory(deps).readDataRoot(root, { batchSize: 2 }).batches()],
  );
  assert.equal(itemPageRows, 2, 'both item rows fit in one SQL page');
  assert.deepEqual(
    output.flatMap(({ settlements }) => settlements.map(({ chunks }) => chunks.length)),
    [count, count],
  );
  assert.deepEqual([...seen.values()], [count, count]);
  assert.deepEqual(
    [...chunkReadAfter.values()],
    [0, 1],
    'the second item’s first chunk read follows the first append',
  );
}

export function checkVerdictHistory(factory: Factory, deps: Deps) {
  const root = deps.v1Roots[0]!;
  let answerRows = 0;
  const output = observeReads(
    (_db, sql, rows) => {
      // Ignore schema and existence probes; a verdict lookup returns facts.
      if (/\bFROM\s+sniffer_verdicts\b/i.test(sql) && !/^\s*SELECT\s+1\b/i.test(sql))
        answerRows += rows.length;
    },
    () => [...factory(deps).readDataRoot(root, { batchSize: 8 }).batches()],
  );
  const settlement = output[0]!.settlements[0]!;
  assert.equal(
    settlement.tier,
    LEVEL_SECURE,
    'SQL must preserve the strongest verdict in the history',
  );
  assert.equal(answerRows, 1);
  assert.equal(
    settlement.level_records.filter(({ place }) => place === 'sniffer_verdict').length,
    1,
  );
}

export function checkWriteRefusal(
  factory: Factory,
  deps: Deps,
  files: string[],
  wal: boolean,
  timestamp: string,
) {
  const root = deps.v1Roots[0]!;
  const originals = files.map((file) => readFileSync(file));
  const checked = new Set<ObservedHandle>();
  const output = observeReads(
    (db, sql) => {
      if (!/\bFROM\s+items\b/i.test(sql) || checked.has(db)) return;
      checked.add(db);
      assert.throws(
        () =>
          db
            .query(v1Schemas.sql.insSync)
            .run('synthetic-write-probe', 'fixture', timestamp, timestamp),
        /readonly|read.only/i,
      );
    },
    () => [...factory(deps).readDataRoot(root, { batchSize: 8 }).batches()],
  );
  assert.equal(checked.size, 1);
  assert.deepEqual(
    output.flatMap(({ batch }) => batch.items.map(({ external_id }) => external_id)),
    wal ? ['checkpointed', 'pending-wal'] : ['checkpointed'],
  );
  assert.deepEqual(
    files.map((file) => readFileSync(file)),
    originals,
  );
}

export function checkByteAccounting(factory: Factory, deps: Deps, model: string, budget: number) {
  const root = deps.v1Roots[0]!;
  const fixture = () => [
    ...factory(deps)
      .readDataRoot(root, {
        batchSize: 8,
        carryVectors: true,
        compatibleEmbeddingModels: new Set([model]),
      })
      .batches(),
  ];
  const baseline = fixture();
  assert.deepEqual(
    baseline.map(({ batch }) => batch.items.length),
    [2],
  );
  assert.ok(baseline[0]!.settlements[0]!.chunks[0]!.embedding?.length);
  const leaves = payloadLeaves({
    item: baseline[0]!.batch.items[0],
    settlement: baseline[0]!.settlements[0],
  });
  // Nullable string and optional media fields from the public item settlement.
  leaves.push(['settlement', 'extract_error']);
  for (const field of ['media_path', 'media_sha256'])
    leaves.push(['settlement', 'chunks', '0', field]);
  const failures: string[] = [];
  for (const leaf of leaves) {
    plantLeaf(leaf, Math.ceil(budget * 0.6));
    const output = fixture();
    if (output.length !== 2 || output.some(({ batch }) => batch.items.length !== 1)) {
      failures.push(leaf.join('.'));
    }
  }
  clearLeaf();
  assert.deepEqual(failures, []);
}
