import v1Schemas from '../../../proving-ground/archive/v1-schemas.json' with { type: 'json' };
import { observeReads, type ObservedHandle } from './reader-page-counter.ts';
import { join } from 'node:path';
import { prepareReader } from './prepared-reader.ts';
import {
  bufferedItems,
  payloadLeaves,
  plantLeaf,
  resetBuffered,
  clearLeaf,
} from './item-byte-probe.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { LEVEL_SECURE } from '@olympus/memory-core';
import { encodeFloat32Vector } from '../../../proving-ground/archive/util.ts';
import { V1_SNIFFER_TIERS } from '../../../proving-ground/archive/v1-names.ts';
import {
  writeV1Ledger,
  writeV1Sniffer,
  writeV1Store,
  writeV1WalSnapshot,
} from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { createV1Reader } from '../src/read/index.ts';
import {
  BODY,
  MODEL,
  TIMESTAMP,
  doorDeps,
  ledgerRow,
  makePaths,
  storeRows,
  storeStem,
  subjectHash,
} from './reader-door-fixtures.ts';

type Paths = ReturnType<typeof makePaths>;

function plant(paths: Paths, count: number, chunksPerItem: number, senderLabel?: string) {
  const subjects = Array.from({ length: count }, (_, index) => ({ id: `retention-item-${index}` }));
  const rows = subjects.map((subject, index) => storeRows(subject, BODY, index + 1));
  const path = storeStem(paths.root);
  writeV1Store(path + '.sqlite', {
    sync_runs: rows.flatMap(({ sync_runs }) => sync_runs),
    items: rows.flatMap(({ items }) =>
      items.map((item) => ({
        ...item,
        sender_label: senderLabel ?? 'Fixture Sender',
      })),
    ),
    chunks: rows.flatMap(({ chunks }, index) =>
      Array.from({ length: chunksPerItem }, (_, chunk_index) => ({
        ...chunks[0]!,
        chunk_index,
        chunk_pk: 1 + index * chunksPerItem + chunk_index,
      })),
    ),
  });
  writeV1Ledger(path + '.tier-ledger.sqlite', { tier_items: subjects.map(ledgerRow) });
  return { path, subjects };
}

function batches(paths: Paths, batchSize = 8, factory = createV1Reader) {
  const deps = doorDeps(paths);
  deps.limits.PUSH_BATCH_MAX_ITEMS = Math.max(batchSize, 2);
  return factory(deps).readDataRoot(paths.root, { batchSize }).batches();
}

async function importProbe(dir: string): Promise<typeof createV1Reader> {
  const { createV1Reader: factory } = await import(join(dir, 'index.ts'));
  return factory;
}

async function prepareProbe(parent: string) {
  const dir = join(parent, 'reader-probe');
  prepareReader(dir);
  return importProbe(dir);
}

function assertChunkOrder(count: number) {
  return withTempDir('l8-chunk-order-', async (dir) => {
    const paths = makePaths(dir);
    plant(paths, 2, count);
    const isolatedReader = join(dir, 'reader-probe');
    prepareReader(isolatedReader);
    const readerFile = join(isolatedReader, 'v1-reader.ts');
    const source = readFileSync(readerFile, 'utf8');
    const append = 'buf.items.push(emitted.item);';
    assert.ok(source.includes(append), 'wire the observer to the batch append');
    writeFileSync(
      readerFile,
      `import { noteBuffered } from ${JSON.stringify(new URL('./item-byte-probe.ts', import.meta.url).href)};\n` +
        source.replace(append, append + ' noteBuffered();'),
    );
    const createProbe = await importProbe(isolatedReader);
    const seen = new Map<number, number>();
    const chunkReadAfter = new Map<number, number>();
    let itemPageRows = 0;
    resetBuffered();
    const deps = doorDeps(paths);
    deps.limits.PUSH_BATCH_MAX_ITEMS = 2;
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
      () => [...createProbe(deps).readDataRoot(paths.root, { batchSize: 2 }).batches()],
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
  });
}

test('Rule 8 audit: a page with two 100,000-chunk items loads chunks one item at a time', () =>
  assertChunkOrder(100_000));
test('Rule 8: the second chunk statement follows the first batch append within one item page', () =>
  assertChunkOrder(64));

test('Rule 8 audit: two 2.5 MB sender labels close separate batches at the 4 MiB cap', () =>
  withTempDir('l8-large-senders-', (dir) => {
    const paths = makePaths(dir);
    const label = 's'.repeat(2_500_000);
    plant(paths, 2, 1, label);
    const output = [...batches(paths)];
    assert.equal(
      output
        .flatMap(({ batch }) => batch.items)
        .filter(({ sender }) => sender?.identities[0]?.display_name === label).length,
      2,
    );
    assert.deepEqual(
      output.map(({ batch }) => batch.items.length),
      [1, 1],
    );
  }));

test('Rule 8: 100,000 historical verdicts return one answer row for their place', () =>
  withTempDir('l8-verdict-history-', async (dir) => {
    const paths = makePaths(dir);
    const {
      path,
      subjects: [subject],
    } = plant(paths, 1, 1);
    const key = subjectHash(subject!);
    writeV1Sniffer(path + '.tier-sniffer.sqlite', {
      sniffer_verdicts: Array.from({ length: 100_000 }, (_, i) => ({
        material_hash: `synthetic-verdict-${i}`,
        model_id: MODEL,
        prompt_version: 'fixture',
        map_revision: 'fixture',
        tier: i === 99_999 ? V1_SNIFFER_TIERS.high : V1_SNIFFER_TIERS.low,
        category: 'fixture',
        confidence: 1,
        decided_at: TIMESTAMP,
        model_subject: key,
      })),
    });
    const probe = await prepareProbe(dir);
    let answerRows = 0;
    const output = observeReads(
      (_db, sql, rows) => {
        // Ignore schema and existence probes; a verdict lookup returns facts.
        if (/\bFROM\s+sniffer_verdicts\b/i.test(sql) && !/^\s*SELECT\s+1\b/i.test(sql))
          answerRows += rows.length;
      },
      () => [...batches(paths, 8, probe)],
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
  }));

test('Vector parity: a missing v1 input hash leaves the chunk owed even when the content hash matches', () =>
  withTempDir('l8-null-vector-hash-', (dir) => {
    const paths = makePaths(dir);
    const subjects = [{ id: 'without-input-hash' }, { id: 'matching-input-hash' }];
    const rows = subjects.map((subject, i) => storeRows(subject, BODY, i + 1));
    const chunks = rows.flatMap(({ chunks }) => chunks);
    const stem = storeStem(paths.root);
    writeV1Store(stem + '.sqlite', {
      sync_runs: rows.flatMap(({ sync_runs }) => sync_runs),
      items: rows.flatMap(({ items }) => items),
      chunks: chunks.map((chunk, index) => ({
        ...chunk,
        embedding_input_hash: index === 0 ? null : chunk.content_hash,
      })),
      embedding_models: [
        {
          model_id: MODEL,
          provider: 'fixture',
          dimension: 2,
          embedding_backend: 'local',
          embedding_epoch: 'fixture',
          cloud_embedding_eligible: 0,
          created_at: TIMESTAMP,
        },
      ],
      chunk_embeddings: chunks.map(({ chunk_pk, item_pk, content_hash }) => ({
        chunk_pk,
        item_pk,
        content_hash,
        model_id: MODEL,
        embedding: encodeFloat32Vector(new Float32Array([1, 0])),
        embedded_at: TIMESTAMP,
      })),
    });
    writeV1Ledger(stem + '.tier-ledger.sqlite', { tier_items: subjects.map(ledgerRow) });
    const output = [
      ...createV1Reader(doorDeps(paths))
        .readDataRoot(paths.root, {
          carryVectors: true,
          compatibleEmbeddingModels: new Set([MODEL]),
        })
        .batches(),
    ];
    const byId = new Map(
      output.flatMap(({ settlements }) =>
        settlements.map((row) => [row.external_id, row] as const),
      ),
    );
    const current = byId.get('matching-input-hash')!.chunks[0]!;
    const owed = byId.get('without-input-hash')!.chunks[0]!;
    assert.equal(current.embedding_model, MODEL);
    assert.ok(current.embedding?.length);
    assert.equal(owed.text, BODY);
    assert.equal(owed.embedding, null);
  }));

for (const wal of [false, true]) {
  test(`Must-hold 2: the factory’s ${wal ? 'staged WAL' : 'regular'} handle refuses a write`, () =>
    withTempDir('l8-door-write-refusal-', async (dir) => {
      const paths = makePaths(dir);
      const dbPath = storeStem(paths.root) + '.sqlite';
      const first = storeRows({ id: 'checkpointed' }, BODY, 1);
      const second = storeRows({ id: 'pending-wal' }, BODY, 2);
      const files = [dbPath];
      if (wal) files.push(writeV1WalSnapshot(dbPath, first, second).walPath);
      else writeV1Store(dbPath, first);
      const originals = files.map((file) => readFileSync(file));
      const probe = await prepareProbe(dir);
      const checked = new Set<ObservedHandle>();
      const output = observeReads(
        (db, sql) => {
          if (!/\bFROM\s+items\b/i.test(sql) || checked.has(db)) return;
          checked.add(db);
          assert.throws(
            () =>
              db
                .query(v1Schemas.sql.insSync)
                .run('synthetic-write-probe', 'fixture', TIMESTAMP, TIMESTAMP),
            /readonly|read.only/i,
          );
        },
        () => [...batches(paths, 8, probe)],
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
    }));
}

test('Rule 8: every carried string and byte field independently closes the batch', () =>
  withTempDir('l8-whole-item-bytes-', async (dir) => {
    const paths = makePaths(dir);
    const { path } = plant(paths, 2, 1);
    const [first, second] = [1, 2].map(
      (pk) => storeRows({ id: 'vector-probe' }, BODY, pk).chunks[0]!,
    );
    writeV1Store(path + '.sqlite', {
      embedding_models: [
        {
          model_id: MODEL,
          provider: 'fixture',
          dimension: 2,
          embedding_backend: 'local',
          embedding_epoch: 'fixture',
          cloud_embedding_eligible: 0,
          created_at: TIMESTAMP,
        },
      ],
      chunk_embeddings: [first!, second!].map(({ chunk_pk, item_pk, content_hash }) => ({
        chunk_pk,
        item_pk,
        content_hash,
        model_id: MODEL,
        embedding: encodeFloat32Vector(new Float32Array([1, 0])),
        embedded_at: TIMESTAMP,
      })),
    });
    const isolatedReader = join(dir, 'reader-probe');
    const budget = 16_384;
    const { changedBatchBytes } = prepareReader(isolatedReader, undefined, budget);
    assert.ok(changedBatchBytes);
    const readerFile = join(isolatedReader, 'v1-reader.ts');
    const source = readFileSync(readerFile, 'utf8');
    const measurement = 'measureItemBytes(emitted.item, settlement)';
    assert.ok(source.includes(measurement), 'wire the probe to the item measurement call');
    writeFileSync(
      readerFile,
      `import { enlargePayload } from ${JSON.stringify(new URL('./item-byte-probe.ts', import.meta.url).href)};\n` +
        source.replace(
          measurement,
          'measureItemBytes(...enlargePayload(emitted.item, settlement))',
        ),
    );
    const createProbe = await importProbe(isolatedReader);
    const deps = doorDeps(paths);
    deps.limits.PUSH_BATCH_MAX_ITEMS = 8;
    const fixture = () => [
      ...createProbe(deps)
        .readDataRoot(paths.root, {
          batchSize: 8,
          carryVectors: true,
          compatibleEmbeddingModels: new Set([MODEL]),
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
  }));
