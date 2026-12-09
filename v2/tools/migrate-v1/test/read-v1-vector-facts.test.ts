import assert from 'node:assert/strict';
import { sha256Hex } from '../../../proving-ground/archive/formats.ts';
import { encodeFloat32Vector } from '../../../proving-ground/archive/util.ts';
import { writeV1Ledger, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import {
  BODY,
  MODEL,
  TIMESTAMP,
  ledgerRow,
  makePaths,
  readFixture,
  storeRows,
  storeStem,
  yieldedItem,
} from './reader-door-fixtures.ts';

test('Vector facts: a current stored vector crosses without a caller compatibility list', () =>
  withTempDir('l8-vector-facts-', (dir) => {
    const paths = makePaths(dir);
    const subject = { id: 'stored-vector' };
    const rows = storeRows(subject, BODY);
    const vectors = new Float32Array([0.25, -0.5, 1]);
    const embedding = encodeFloat32Vector(vectors);
    const model = {
      model_id: MODEL,
      provider: 'fixture-provider',
      dimension: 4, // Deliberately distinct from the number of stored values.
      embedding_backend: 'local',
      embedding_epoch: 'fixture-epoch',
      cloud_embedding_eligible: 0,
      created_at: TIMESTAMP,
    };
    const inputHash = sha256Hex('Synthetic embedding input distinct from the chunk text.');
    const chunk = { ...rows.chunks[0]!, embedding_input_hash: inputHash };
    const stem = storeStem(paths.root);
    writeV1Store(stem + '.sqlite', {
      ...rows,
      chunks: [chunk],
      embedding_models: [model],
      chunk_embeddings: [
        {
          chunk_pk: chunk.chunk_pk,
          item_pk: chunk.item_pk,
          content_hash: inputHash,
          model_id: model.model_id,
          embedding,
          embedded_at: TIMESTAMP,
        },
      ],
    });
    writeV1Ledger(stem + '.tier-ledger.sqlite', { tier_items: [ledgerRow(subject)] });

    const snapshot = readFixture(paths, { carryVectors: true });
    const { settlement } = yieldedItem(snapshot, subject.id);
    assert.equal(settlement.chunks.length, 1);
    const stored = settlement.chunks[0] as (typeof settlement.chunks)[number] & {
      embedding_provider?: string | null;
      embedding_backend?: string | null;
      embedding_epoch?: string | null;
      embedding_current?: boolean;
      embedding_stored_numbers?: number;
    };
    assert.deepEqual(
      {
        model: stored.embedding_model,
        provider: stored.embedding_provider,
        backend: stored.embedding_backend,
        dimension: stored.embedding_dim,
        epoch: stored.embedding_epoch,
        current: stored.embedding_current,
        storedNumbers: stored.embedding_stored_numbers,
        vector: stored.embedding === null ? null : [...stored.embedding],
      },
      {
        model: model.model_id,
        provider: model.provider,
        backend: model.embedding_backend,
        dimension: model.dimension,
        epoch: model.embedding_epoch,
        current: true,
        storedNumbers: vectors.length,
        vector: [...embedding],
      },
    );
  }));
