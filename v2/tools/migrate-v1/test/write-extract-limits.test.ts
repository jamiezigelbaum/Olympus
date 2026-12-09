import assert from 'node:assert/strict';
import {
  DEFAULT_LIMITS,
  type Chunk,
  type ImportSettledItemInput,
  type UpsertItemResult,
} from '@olympus/memory-core';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import {
  writeV1Extraction,
  writeV1Ledger,
  writeV1Root,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { createV1Reader, type MigratedSourceBatch } from '../src/read/index.ts';
import { V1_BATCH_MAX_BYTES, V1_READ_PAGE_SIZE } from '../src/read/v1-sql.ts';
import { currentVersion, extractionFile, failedJob, source } from './file-state-fixtures.ts';
import { TIMESTAMP, ledgerRow, storeRows, storeStem } from './reader-door-fixtures.ts';
import { migrationDoor, oracle, paths, successful, watchStore } from './write-door-fixtures.ts';
import { evidenceScope, readItems, withEvidenceStore } from './write-store-evidence.ts';

const V1_CHUNK_CHARS = 4_000; // number-ok: v1-archive src/workers/connector-store/local-index.ts:273
const V1_CUT_CHARS = 2_000_000; // number-ok: v1-archive src/workers/file-extraction/extractors/bounded-text.ts:27
const PIECES = 500; // number-ok: requested synthetic large-item shape
const LARGE_TEXT_BYTES = 2_200_000; // number-ok: requested synthetic UTF-8 payload size

function plantTextFile(p: ReturnType<typeof paths>, id: string, pieces: readonly string[]) {
  writeV1Root(p.root);
  const subject = { id, provider: 'dropbox' };
  const rows = storeRows(subject, '');
  const body = pieces.join('');
  const item = {
    ...rows.items[0]!,
    locator_uri: `/Working/${id}`,
    source_version: currentVersion,
    content_hash: sha256Hex(body),
  };
  const stem = storeStem(p.root, undefined, source);
  writeV1Store(`${stem}.sqlite`, {
    sync_runs: rows.sync_runs.map((row) => ({ ...row, connector_id: source })),
    items: [item],
    // v1-archive src/workers/connector-store/local-index.ts:14293 gives each chunk one item_pk.
    chunks: pieces.map((text, index) => {
      const hash = sha256Hex(text);
      return {
        chunk_pk: index + 1,
        item_pk: item.item_pk,
        chunk_index: index,
        bounded_text: text,
        content_hash: hash,
        embedding_input_hash: hash,
        indexed_at: TIMESTAMP,
      };
    }),
  });
  writeV1Ledger(`${stem}.tier-ledger.sqlite`, { tier_items: [ledgerRow(subject)] });
  return { subject, item, body };
}

test('migrateV1 stores v1 bounded text as ready and partial without an extract error', () =>
  withTempDir('l14-cut-text-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    const pieces = Array.from({ length: V1_CUT_CHARS / V1_CHUNK_CHARS }, () =>
      'a'.repeat(V1_CHUNK_CHARS),
    );
    const { subject, item, body } = plantTextFile(p, 'cut-file.txt', pieces);
    const job = {
      ...failedJob(subject),
      corpus_id: item.sync_run_id,
      local_item_id: item.local_item_id,
      content_hash: item.content_hash,
      status: 'completed',
      last_error_kind: null,
    };
    writeV1Extraction(extractionFile({ root: p.root, workDir: p.workDir, v2DataDir: p.dataDir }), {
      extraction_jobs: [job],
      // v1-archive bounded-text.ts:150 and job-store.ts:2568.
      extraction_artifacts: [
        {
          corpus_id: job.corpus_id,
          local_item_id: job.local_item_id,
          job_id: job.job_id,
          extractor_kind: job.extractor_kind,
          extractor_version: job.extractor_version,
          artifact_index: 0,
          artifact_kind: 'document',
          structural_ref_json: JSON.stringify({
            kind: 'whole_file',
            artifact: 'text',
            sourceChars: V1_CUT_CHARS + V1_CHUNK_CHARS,
            truncationReason: 'max_bounded_text_chars',
          }),
          warnings_json: JSON.stringify(['bounded_text_truncated']),
          chars: body.length,
          derived_at: TIMESTAMP,
        },
      ],
    });

    const cut = [...oracle(p).batches()]
      .flatMap(({ settlements }) => settlements)
      .find(({ external_id }) => external_id === subject.id);
    assert.equal(cut?.extract_partial, true);
    await successful(p);
    const items = await withEvidenceStore(p.dataDir, readItems);
    const stored = items.find(({ external_id }) => external_id === subject.id);
    assert.ok(stored?.body_text);
    assert.equal(sha256Hex(stored.body_text), sha256Hex(body));
    assert.deepEqual(
      [stored.extract_status, stored.extract_partial, stored.extract_error],
      ['ready', true, null],
    );
  }));

test('migrateV1 stores all 500 pieces and 2.2 MB of text within the named byte and row limits at the reader and Store doors', () =>
  withTempDir('l14-large-text-', async (dir) => {
    migrationDoor();
    const p = paths(dir);
    const extraBytesPerPiece = (LARGE_TEXT_BYTES - PIECES * V1_CHUNK_CHARS) / PIECES;
    const pieces = Array.from({ length: PIECES }, (_, index) => {
      const marker = `piece-${index}:`;
      return (
        marker +
        'é'.repeat(extraBytesPerPiece) +
        'a'.repeat(V1_CHUNK_CHARS - extraBytesPerPiece - marker.length)
      );
    });
    const { subject, body } = plantTextFile(p, 'large-file.txt', pieces);

    let imports = 0;
    let readPieces = 0;
    const committedIds: string[] = [];
    await successful(p, {
      createReader(deps) {
        const reader = createV1Reader(deps);
        return {
          ...reader,
          readDataRoot(root, options) {
            const snapshot = reader.readDataRoot(root, options);
            function observe(batch: MigratedSourceBatch) {
              for (const settlement of batch.settlements) {
                if (settlement.external_id === subject.id) readPieces += settlement.chunks.length;
              }
              assert.ok(batch.settlements.length <= V1_READ_PAGE_SIZE);
              return batch;
            }
            return {
              ...snapshot,
              *pages() {
                for (const page of snapshot.pages()) yield 'batch' in page ? observe(page) : page;
              },
              *batches() {
                for (const batch of snapshot.batches()) yield observe(batch);
              },
            };
          },
        };
      },
      openStore: watchStore(
        (method, [input]) => {
          if (method !== 'importSettledItem') return;
          const item = input as ImportSettledItemInput;
          if (item.external_id !== subject.id) return;
          imports++;
          assert.ok(
            Buffer.byteLength(JSON.stringify(item)) <= V1_BATCH_MAX_BYTES,
            'writer input exceeds the v1 batch byte limit',
          );
          assert.ok((item.chunks?.length ?? 0) <= DEFAULT_LIMITS.STORE_PAGE_ROWS);
        },
        (method, [input], receipt) => {
          if (
            method === 'importSettledItem' &&
            (input as ImportSettledItemInput).external_id === subject.id
          ) {
            committedIds.push((receipt as UpsertItemResult).item_id);
          }
        },
      ),
    });
    assert.equal(readPieces, PIECES, 'all planted v1 pieces crossed the real reader door');
    assert.equal(imports, 1, 'one planted item passed through the settled import door');
    await withEvidenceStore(p.dataDir, async (store) => {
      const items = await readItems(store);
      const stored = items.find(({ external_id }) => external_id === subject.id);
      assert.ok(stored?.body_text);
      assert.deepEqual(committedIds, [stored.id]);
      assert.equal(Buffer.byteLength(stored.body_text), LARGE_TEXT_BYTES);
      assert.equal(sha256Hex(stored.body_text), sha256Hex(body));

      const chunks = new Map<string, Chunk>();
      const limit = DEFAULT_LIMITS.LIST_MAX_LIMIT;
      // Seek through character windows small enough for the scoped Store read.
      const window = V1_CHUNK_CHARS * (limit - 1);
      for (let from = 0; from < body.length; from += window) {
        const rows = await store.getChunksForItem(evidenceScope, stored.id, {
          from_char: from,
          to_char: from + window,
          limit,
        });
        assert.ok(rows.length < limit, 'scoped chunk window was capped');
        for (const row of rows) chunks.set(row.id, row);
      }
      assert.deepEqual(
        [...chunks.values()].map(({ item_id, last_item_id, chunk_index, text }) => [
          item_id,
          last_item_id,
          chunk_index,
          sha256Hex(text),
        ]),
        pieces.map((text, index) => [stored.id, null, index, sha256Hex(text)]),
      );
    });
  }));
