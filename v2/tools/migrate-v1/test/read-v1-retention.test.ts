import { join } from 'node:path';
import { prepareReader, runReaderProbe } from './prepared-reader.ts';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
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

function batches(paths: Paths, batchSize = 8) {
  const deps = doorDeps(paths);
  deps.limits.PUSH_BATCH_MAX_ITEMS = Math.max(batchSize, 2);
  return createV1Reader(deps).readDataRoot(paths.root, { batchSize }).batches();
}

function assertChunkOrder(count: number) {
  return withTempDir('l8-chunk-order-', (dir) => {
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
    runReaderProbe(isolatedReader, 'checkChunkOrder', doorDeps(paths), count);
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
  withTempDir('l8-verdict-history-', (dir) => {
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
    const probeDir = join(dir, 'reader-probe');
    prepareReader(probeDir);
    const deps = doorDeps(paths);
    deps.limits.PUSH_BATCH_MAX_ITEMS = 8;
    runReaderProbe(probeDir, 'checkVerdictHistory', deps);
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
    withTempDir('l8-door-write-refusal-', (dir) => {
      const paths = makePaths(dir);
      const dbPath = storeStem(paths.root) + '.sqlite';
      const first = storeRows({ id: 'checkpointed' }, BODY, 1);
      const second = storeRows({ id: 'pending-wal' }, BODY, 2);
      const files = [dbPath];
      if (wal) files.push(writeV1WalSnapshot(dbPath, first, second).walPath);
      else writeV1Store(dbPath, first);
      const probeDir = join(dir, 'reader-probe');
      prepareReader(probeDir);
      const deps = doorDeps(paths);
      deps.limits.PUSH_BATCH_MAX_ITEMS = 8;
      runReaderProbe(probeDir, 'checkWriteRefusal', deps, files, wal, TIMESTAMP);
    }));
}

test('Rule 8: every carried string and byte field independently closes the batch', () =>
  withTempDir('l8-whole-item-bytes-', (dir) => {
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
    const deps = doorDeps(paths);
    deps.limits.PUSH_BATCH_MAX_ITEMS = 8;
    runReaderProbe(isolatedReader, 'checkByteAccounting', deps, MODEL, budget);
  }));
