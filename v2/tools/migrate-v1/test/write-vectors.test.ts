import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LIMITS,
  type ImportSettledItemInput,
  makeIndexVersion,
} from '@olympus/memory-core';
import { createScriptedSecretScreen } from '@olympus/memory-core/conformance/store';
import { openStore } from '@olympus/memory-core/store';
import { embedSpaceId, parseModelsYaml } from '../../../packages/models/src/registry.ts';
import { encodeFloat32Vector } from '../../../proving-ground/archive/util.ts';
import { writeV1Ledger, writeV1Store } from '../../../proving-ground/archive/v1-writer.ts';
import { test, withTempDir } from '../../../testkit.ts';
import { runMigrationCli } from './write-cli-run.ts';
import { BODY, TIMESTAMP, ledgerRow, storeRows, storeStem } from './reader-door-fixtures.ts';
import {
  migrationDoor,
  paths,
  successful,
  v1VectorModel,
  watchStore,
} from './write-door-fixtures.ts';
import {
  evidenceScope,
  inspectDb,
  inspectImportedItems,
  readItems,
  withEvidenceStore,
} from './write-store-evidence.ts';

const weights = 'e7a8a2204b91e0f96e92960e84a09a89212e1633dcb7575a9bf3378b4df77f4c';
const dimension = 768; // v1's stored vector format
const epoch = 'fixture-epoch-unrelated-to-v2';
const vector = encodeFloat32Vector(
  Float32Array.from({ length: dimension }, (_, i) => (i % 2 ? 0.25 : -0.5)),
);

function vectorArchive(root: string) {
  const fixtures = [
    { id: 'good' },
    { id: 'other-epoch', epoch: 'other-fixture-epoch' },
    { id: 'model', modelId: 'made-up-other-vector' },
    { id: 'provider', provider: 'made-up-provider' },
    // v1-archive:src/workers/connector-store/local-index.ts:23952 allows local or cloud.
    { id: 'backend', backend: 'cloud' },
    { id: 'dimension', dim: dimension - 1 },
    { id: 'stale-hash', stale: true },
    { id: 'missing-input-hash', missingHash: true },
    { id: 'stored-length', bytes: vector.slice(0, -Float32Array.BYTES_PER_ELEMENT) },
    { id: 'absent', absent: true },
  ];
  // Each case has a separate account and store slot so the same v1 model id can
  // have different model-table facts, with exactly one changed fact per bad row.
  for (const [i, fixture] of fixtures.entries()) {
    const subject = { id: fixture.id, account: 'fixture-account-' + i };
    const rows = storeRows(subject, BODY + ' ' + fixture.id);
    const stem = storeStem(root).replace('/1/stores/', `/${i + 1}/stores/`);
    const piece = rows.chunks[0]!;
    const modelId = fixture.modelId ?? v1VectorModel;
    writeV1Store(stem + '.sqlite', {
      ...rows,
      chunks: [
        { ...piece, embedding_input_hash: fixture.missingHash ? null : piece.embedding_input_hash },
      ],
      embedding_models: [
        {
          model_id: modelId,
          provider: fixture.provider ?? 'built-in',
          embedding_backend: fixture.backend ?? 'local',
          dimension: fixture.dim ?? dimension,
          embedding_epoch: fixture.epoch ?? epoch,
          cloud_embedding_eligible: 0,
          created_at: TIMESTAMP,
        },
      ],
      chunk_embeddings: fixture.absent
        ? []
        : [
            {
              chunk_pk: piece.chunk_pk,
              item_pk: piece.item_pk,
              content_hash: fixture.stale
                ? 'f'.repeat(piece.content_hash.length)
                : piece.embedding_input_hash,
              model_id: modelId,
              embedding: fixture.bytes ?? vector,
              embedded_at: TIMESTAMP,
            },
          ],
    });
    writeV1Ledger(stem + '.tier-ledger.sqlite', { tier_items: [ledgerRow(subject)] });
  }
  return fixtures;
}

test('Vector search ranks each migrated item first for its own carried vector', () =>
  withTempDir('l14-vector-search-', async (dir) => {
    const p = paths(dir);
    const subjects = [
      { id: 'first-vector.txt', account: 'vector-search' },
      { id: 'second-vector.txt', account: 'vector-search' },
    ];
    const vectors = subjects.map((_, index) => {
      const values = new Float32Array(dimension);
      values[index] = 1;
      return values;
    });
    const rows = subjects.map((subject, index) => storeRows(subject, BODY + subject.id, index + 1));
    const chunks = rows.flatMap((row) => row.chunks);
    const stem = storeStem(p.root);
    writeV1Store(stem + '.sqlite', {
      sync_runs: rows.flatMap((row) => row.sync_runs),
      items: rows.flatMap((row) => row.items),
      chunks,
      embedding_models: [
        {
          model_id: v1VectorModel,
          provider: 'built-in',
          embedding_backend: 'local',
          dimension,
          embedding_epoch: epoch,
          cloud_embedding_eligible: 0,
          created_at: TIMESTAMP,
        },
      ],
      chunk_embeddings: chunks.map((chunk, index) => ({
        chunk_pk: chunk.chunk_pk,
        item_pk: chunk.item_pk,
        content_hash: chunk.embedding_input_hash,
        model_id: v1VectorModel,
        embedding: encodeFloat32Vector(vectors[index]!),
        embedded_at: TIMESTAMP,
      })),
    });
    writeV1Ledger(stem + '.tier-ledger.sqlite', {
      tier_items: subjects.map((row) => ledgerRow(row)),
    });

    await successful(p);
    const shippedModels = readFileSync(
      new URL('../../../packages/models/models.yaml', import.meta.url),
      'utf8',
    );
    const version = makeIndexVersion(embedSpaceId(parseModelsYaml(shippedModels).jobs.embed[0]!));
    const store = await openStore(p.dataDir, {
      limits: DEFAULT_LIMITS,
      secretScreen: createScriptedSecretScreen(),
    });
    try {
      // The engine activates the index after migration.
      await store.setActiveIndexVersion(version);
      const items = await readItems(store);
      for (const [index, { id }] of subjects.entries()) {
        const item = items.find(({ external_id }) => external_id === id);
        assert.ok(item, id);
        const { hits } = await store.searchVectors(evidenceScope, {
          vector: vectors[index]!,
          limit: 1,
        });
        assert.equal(hits[0]?.item_id, item.id, id);
      }
    } finally {
      await store.close();
    }
  }));

for (const policy of ['shipped', 'checksum', 'space'] as const) {
  test(`Vectors (${policy}): carry unchanged bytes only on four stored facts, pinned weights and matching space`, () =>
    withTempDir('l14-vectors-', async (dir) => {
      // This stays red until the spine exports the version maker in L0 Amendment 47.
      // @ts-ignore L0 Amendment 47 adds this named export to the package entry.
      const { makeIndexVersion } = await import('@olympus/memory-core');
      assert.equal(
        typeof makeIndexVersion,
        'function',
        'memory-core must export the shared index version maker',
      );
      migrationDoor();
      const p = paths(dir);
      const fixtures = vectorArchive(p.root);
      const file = fileURLToPath(new URL('../../../packages/models/models.yaml', import.meta.url));
      const shipped = readFileSync(file, 'utf8');
      assert.ok(shipped.includes(weights));
      const shippedModelsFile = join(dir, 'shipped.yaml');
      const modelsFile = join(dir, 'effective.yaml');
      const shippedText =
        policy === 'checksum' ? shipped.replace(weights, 'a'.repeat(weights.length)) : shipped;
      const effectiveText =
        policy === 'space'
          ? shippedText.replace(/^(\s*document_prefix:).*$/m, '$1 "made-up prefix "')
          : shippedText;
      const shippedSpace = embedSpaceId(parseModelsYaml(shippedText).jobs.embed[0]!);
      const effectiveSpace = embedSpaceId(parseModelsYaml(effectiveText).jobs.embed[0]!);
      assert.equal(shippedSpace === effectiveSpace, policy !== 'space');
      writeFileSync(shippedModelsFile, shippedText);
      writeFileSync(modelsFile, effectiveText);
      let activations = 0;
      const writes = new Map<string, NonNullable<ImportSettledItemInput['chunks']>[number]>();

      const rows = new Map<string, readonly string[]>();
      const result = await successful(p, {
        shippedModelsFile,
        modelsFile,
        onParityRow: (row) => rows.set(row.v1Id, row.codes),
        openStore: watchStore((method, [input]) => {
          if (method === 'setActiveIndexVersion') activations++;
          if (method === 'importSettledItem') {
            const item = input as ImportSettledItemInput;
            assert.equal(item.chunks?.length, 1, item.external_id);
            writes.set(item.external_id, item.chunks![0]!);
          }
        }),
      });
      // The later embed ruling assigns activation to the engine's first start.
      assert.equal(activations, 0);
      const data = await inspectDb(p.dataDir);
      const inspected = await withEvidenceStore(p.dataDir, (store) =>
        inspectImportedItems(
          store,
          data.items.map(({ account_id, source, part, external_id }) => ({
            account_id,
            source,
            part,
            external_id,
          })),
        ),
      );
      const vectors = new Map(inspected.map((row) => [row?.item_id, row?.holds.vectors]));
      const versions = new Set<string>();
      let carried = 0;
      for (const fixture of fixtures) {
        const item = data.items.find((row) => row.external_id === fixture.id);
        assert.ok(item, fixture.id);
        const chunks = data.chunks.filter((chunk) => chunk.item_id === item.id);
        assert.equal(chunks.length, 1, fixture.id);
        const chunk = chunks[0]!;
        const written = writes.get(fixture.id);
        assert.ok(written, fixture.id);
        if (policy === 'shipped' && ['good', 'other-epoch'].includes(fixture.id)) {
          assert.deepEqual([...(written.embedding ?? [])], [...vector], fixture.id);
          assert.equal(vectors.get(item.id), true, fixture.id);
          assert.ok(chunk.index_version);
          versions.add(chunk.index_version);
          carried++;
        } else {
          assert.equal(written.embedding ?? null, null, fixture.id);
          assert.equal(vectors.get(item.id), false, fixture.id);
          const reason =
            policy === 'space'
              ? 'embed_space_changed'
              : policy === 'checksum'
                ? 'embed_weights_changed'
                : 'vector_owed';
          assert.ok(rows.get(fixture.id)?.includes(reason), fixture.id);
        }
      }
      assert.equal(result.counts.carriedVectors, carried);
      assert.equal(result.counts.owedVectors, fixtures.length - carried);
      if (policy === 'shipped') {
        assert.equal(versions.size, 1);
        assert.equal(result.counts.vectorEpochs[epoch], 1);
        assert.equal(result.counts.vectorEpochs['other-fixture-epoch'], 1);
        // Exercise the post-migration handoff once on the same real store.
        const store = await openStore(p.dataDir, {
          limits: DEFAULT_LIMITS,
          secretScreen: {
            rulesVersion: 'fixture',
            screen: () => ({
              secret_detected: false,
              masked_title: null,
              masked_metadata: null,
              rules_version: 'fixture',
            }),
          },
        });
        try {
          assert.equal(await store.getActiveIndexVersion(), null);
          const version = makeIndexVersion(shippedSpace);
          assert.deepEqual([...versions], [version]);
          const { changed, embed_owed } = await store.setActiveIndexVersion(version);
          assert.equal(changed, true);
          assert.equal(embed_owed, result.counts.owedVectors);

          const vectorHits = await store.searchVectors(evidenceScope, {
            vector: new Float32Array(vector.buffer, vector.byteOffset, dimension),
            limit: fixtures.length,
          });
          assert.deepEqual(
            vectorHits.hits.map(({ item_id }) => item_id).sort(),
            data.items
              .filter(({ external_id }) => ['good', 'other-epoch'].includes(external_id))
              .map(({ id }) => id)
              .sort(),
          );
          const ftsHits = await store.searchFts(evidenceScope, {
            query: 'workshop',
            limit: fixtures.length,
          });
          assert.deepEqual(
            ftsHits.hits.map(({ item_id }) => item_id).sort(),
            data.items.map(({ id }) => id).sort(),
          );
        } finally {
          await store.close();
        }
      }
    }));
}

test('The CLI emits per-item rows and counts only vectors present at the destination', () =>
  withTempDir('l14-cli-vector-parity-', async (dir) => {
    const p = paths(dir);
    const fixtures = vectorArchive(p.root);
    const yaml = readFileSync(
      new URL('../../../packages/models/models.yaml', import.meta.url),
      'utf8',
    );
    const changed = yaml.replace(weights, 'a'.repeat(weights.length));
    assert.notEqual(changed, yaml);
    const shippedModelsFile = join(dir, 'different-weights.yaml');
    writeFileSync(shippedModelsFile, changed);
    await successful(p, { shippedModelsFile });

    const inspected = await withEvidenceStore(p.dataDir, async (store) => {
      const items = await readItems(store);
      return inspectImportedItems(
        store,
        items.map(({ account_id, source, part, external_id }) => ({
          account_id,
          source,
          part,
          external_id,
        })),
      );
    });
    assert.equal(inspected.length, fixtures.length);
    assert.ok(inspected.every((row) => row !== null && !row.holds.vectors));

    const { status, stdout, stderr } = await runMigrationCli(p, '--verify-only');
    assert.equal(status, 0, stderr || stdout);
    const lines = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const report = lines.find((line) => line.counts);
    assert.ok(report, stdout);
    const rows = report.rows ?? lines.filter((line) => 'v1Id' in line);
    assert.deepEqual(
      {
        subjects: rows.map((row: { v1Id: string }) => row.v1Id).sort(),
        carried: report.counts.carriedVectors,
        owed: report.counts.owedVectors,
      },
      {
        subjects: fixtures.map(({ id }) => id).sort(),
        carried: 0,
        owed: fixtures.length,
      },
    );
  }));
