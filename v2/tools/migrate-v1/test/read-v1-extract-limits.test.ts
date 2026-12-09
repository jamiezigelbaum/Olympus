import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { RecordExtractResultInput } from '@olympus/memory-core';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import {
  writeV1Extraction,
  writeV1Ledger,
  writeV1Store,
} from '../../../proving-ground/archive/v1-writer.ts';
import { expect, fail, test, withTempDir } from '../../../testkit.ts';
import { V1_BATCH_MAX_BYTES, V1_READ_PAGE_SIZE } from '../src/read/v1-sql.ts';
import { currentVersion, extractionFile, failedJob, source } from './file-state-fixtures.ts';
import { prepareReader } from './prepared-reader.ts';
import {
  TIMESTAMP,
  doorDeps,
  ledgerRow,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  yieldedItem,
} from './reader-door-fixtures.ts';
import type { PageCounterResult } from './reader-page-counter.ts';

const V1_CHUNK_CHARS = 4_000; // number-ok: v1-archive src/workers/connector-store/local-index.ts:273
const PIECES = 500; // number-ok: requested synthetic large-item shape
const V1_CUT_CHARS = 2_000_000; // number-ok: v1-archive src/workers/file-extraction/extractors/bounded-text.ts:27
const LARGE_TEXT_BYTES = 2_200_000; // number-ok: requested synthetic UTF-8 payload size

function plantFile(paths: ReturnType<typeof makePaths>, id: string, pieces: readonly string[]) {
  const subject = { id, provider: 'dropbox' };
  const rows = storeRows(subject, '');
  const item = rows.items[0]!;
  const body = pieces.join('');
  const stem = storeStem(paths.root, undefined, source);
  writeV1Store(`${stem}.sqlite`, {
    sync_runs: rows.sync_runs.map((run) => ({ ...run, connector_id: source })),
    items: [
      {
        ...item,
        locator_uri: `/Working/${id}.txt`,
        source_version: currentVersion,
        content_hash: sha256Hex(body),
      },
    ],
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

test('A v1 bounded-text cut yields a partial extraction with the partial_read code', () =>
  withTempDir('l8-cut-text-', (dir) => {
    const paths = makePaths(dir);
    const pieces = Array.from({ length: V1_CUT_CHARS / V1_CHUNK_CHARS }, () =>
      'a'.repeat(V1_CHUNK_CHARS),
    );
    const { subject, item, body } = plantFile(paths, 'cut-file', pieces);
    const job = {
      ...failedJob(subject),
      corpus_id: item.sync_run_id,
      local_item_id: item.local_item_id,
      content_hash: sha256Hex(body),
      status: 'completed',
      last_error_kind: null,
    };
    writeV1Extraction(extractionFile(paths), {
      extraction_jobs: [job],
      // v1-archive bounded-text.ts:206-228 and job-store.ts:2568-2581.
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
    const output = yieldedItem(readFixture(paths), subject.id);
    expect(sha256Hex(output.item.body_text ?? '')).toBe(sha256Hex(body));
    expect(output.settlement.extract_status).toBe('ready');
    const settlement: typeof output.settlement & Pick<RecordExtractResultInput, 'extract_partial'> =
      output.settlement;
    expect({
      extract_partial: settlement.extract_partial,
      extract_error: settlement.extract_error,
    }).toEqual({ extract_partial: true, extract_error: 'partial_read' });
  }));

test('A 500-piece, 2.2 MB v1 item yields intact within the reader batch and SQL row limits', () =>
  withTempDir('l8-large-text-', (dir) => {
    const paths = makePaths(dir);
    const multibyteCharsPerPiece = (LARGE_TEXT_BYTES - PIECES * V1_CHUNK_CHARS) / PIECES;
    const pieces = Array.from({ length: PIECES }, (_, index) => {
      const marker = `piece-${index}:`;
      return (
        marker +
        'é'.repeat(multibyteCharsPerPiece) +
        'a'.repeat(V1_CHUNK_CHARS - multibyteCharsPerPiece - marker.length)
      );
    });
    const { subject, body } = plantFile(paths, 'large-file', pieces);
    const { entry } = prepareReader(join(dir, 'reader'));
    const result = spawnSync(
      process.execPath,
      [entry, JSON.stringify({ deps: doorDeps(paths), models: [] })],
      { encoding: 'utf8', maxBuffer: V1_BATCH_MAX_BYTES + LARGE_TEXT_BYTES },
    );
    if (result.error || result.status !== 0) fail(result.error?.message ?? result.stderr);
    const { batchIds, items, reads } = JSON.parse(result.stdout) as PageCounterResult;
    expect(batchIds.filter((ids) => ids.length > 0)).toEqual([[subject.id]]);
    expect(items).toHaveLength(1);
    const output = JSON.parse(items[0]!) as ReturnType<typeof yieldedItem>;
    expect(sha256Hex(output.item.body_text ?? '')).toBe(sha256Hex(body));
    expect(output.settlement.chunks.map(({ text }) => sha256Hex(text))).toEqual(
      pieces.map(sha256Hex),
    );

    const chunkReads = reads.filter(([sql]) => /\bFROM\s+chunks\b/i.test(sql));
    expect(chunkReads.some(([, rows]) => rows > 0)).toBe(true);
    for (const [sql, rows] of reads) {
      if (rows > V1_READ_PAGE_SIZE) fail(`${rows} rows exceeds ${V1_READ_PAGE_SIZE}: ${sql}`);
    }

    // The body and pieces are both present in the same yielded batch.
    const textBytes =
      Buffer.byteLength(output.item.body_text ?? '') +
      output.settlement.chunks.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0);
    expect(textBytes).toBeLessThanOrEqual(V1_BATCH_MAX_BYTES);
  }));
