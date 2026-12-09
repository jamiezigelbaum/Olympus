import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import { test, withTempDir } from '../../../../testkit.ts';
import type { ImportSettledItemInput, UpsertItemResult } from '../../src/contracts/store.ts';
import { DEFAULT_LIMITS } from '../../src/limits.ts';
import { defaultSecretScreen } from '../../src/secrets/index.ts';
import { openDatabase, type SqliteDatabase } from '../../src/store/driver.ts';
import { openStore } from '../../src/store/index.ts';
import { LEVEL_PRIVATE, LEVEL_SECRET, LEVEL_SECURE } from '../../src/types.ts';
import { chunk, dbName, source } from './ended-item-fixture.ts';

async function withImportStore(
  run: (fixture: {
    db: SqliteDatabase;
    importItem: (input: Partial<ImportSettledItemInput>) => Promise<UpsertItemResult>;
  }) => Promise<void>,
) {
  await withTempDir('l1-settled-import-', async (dir) => {
    const store = await openStore(dir, {
      limits: DEFAULT_LIMITS,
      secretScreen: defaultSecretScreen,
    });
    try {
      const account = await store.upsertAccount({
        source,
        external_account_id: 'mover-fixture',
        display_name: 'Mover fixture',
      });
      const db = await openDatabase(join(dir, dbName), { limits: DEFAULT_LIMITS });
      try {
        await run({
          db,
          importItem: (input) =>
            store.importSettledItem({
              source,
              account_id: account.id,
              external_id: 'fixture-item',
              media_kind: 'text',
              extract_status: 'ready',
              settled_tier: LEVEL_PRIVATE,
              settled_tier_source: 'manual',
              ...input,
            }),
        });
      } finally {
        db.close();
      }
    } finally {
      await store.close();
    }
  });
}

function assertNoOrphanSearchRows(db: SqliteDatabase, step: string) {
  // With rank 1, FTS5 compares the actual postings to the external content table.
  // A plain SELECT on an external-content FTS table reads the backing table instead.
  for (const index of ['chunks_fts', 'names_trigram_fts']) {
    assert.doesNotThrow(
      () => db.exec(`INSERT INTO ${index}(${index}, rank) VALUES ('integrity-check', 1)`),
      `${step}: ${index} postings disagree with their backing rows`,
    );
  }
  assert.equal(
    db
      .prepare(`
      SELECT c.id
      FROM chunks c
      LEFT JOIN items i ON i.id = c.item_id
      LEFT JOIN chunk_effective_levels e ON e.chunk_id = c.id
      WHERE i.id IS NULL OR i.status != 'live' OR i.tier = ?
        OR e.chunk_id IS NULL OR e.is_live != 1 OR e.effective_tier = ?
      LIMIT 1
    `)
      .get(LEVEL_SECRET, LEVEL_SECRET),
    undefined,
    `${step}: a full-text backing row has a missing or ended item`,
  );
  assert.equal(
    db
      .prepare(`
      SELECT n.entity_id, n.target_id
      FROM names_fts_entries n
      LEFT JOIN items entity ON entity.id = n.entity_id
      LEFT JOIN items target ON target.id = n.target_id
      WHERE n.entity_kind = 'item' AND (
        entity.id IS NULL OR entity.status != 'live' OR entity.tier = ?
        OR target.id IS NULL OR target.status != 'live' OR target.tier = ?
      )
      LIMIT 1
    `)
      .get(LEVEL_SECRET, LEVEL_SECRET),
    undefined,
    `${step}: a name backing row has a missing or ended item`,
  );
}

test('settled imports and reimports leave no orphan full-text or name rows', async () => {
  await withImportStore(async ({ db, importItem }) => {
    const cases = [
      { name: 'private', tier: LEVEL_PRIVATE, status: 'live' },
      { name: 'secure', tier: LEVEL_SECURE, status: 'live' },
      { name: 'secret', tier: LEVEL_SECRET, status: 'live' },
      { name: 'removed', tier: LEVEL_SECURE, status: 'deleted' },
    ] as const;
    const importRevision = async (
      name: string,
      revision: string,
      tier: ImportSettledItemInput['settled_tier'],
      status: NonNullable<ImportSettledItemInput['status']>,
    ) => {
      const key = `${name}-${revision}`;
      const firstText = `First passage ${key}`;
      const secondText = `Second passage ${key}`;
      const body = `${firstText}\n${secondText}`;
      const { item_id } = await importItem({
        external_id: name,
        status,
        title: `Title ${key}`,
        body_text: body,
        body_hash: key,
        screened_hash: key,
        settled_tier: tier,
        chunks: [
          chunk(`${key}-first`, firstText),
          {
            ...chunk(`${key}-second`, secondText),
            chunk_index: 1,
            start_char: firstText.length + 1,
            end_char: body.length,
          },
        ],
      });
      assert.deepEqual(
        db.prepare('SELECT tier, status FROM items WHERE id = ?').get(item_id),
        { tier, status },
        key,
      );
      const searchable = tier !== LEVEL_SECRET && status === 'live';
      assert.deepEqual(
        db.prepare('SELECT id FROM chunks WHERE item_id = ? ORDER BY chunk_index').all(2, item_id),
        searchable ? [{ id: `chunk-${key}-first` }, { id: `chunk-${key}-second` }] : [],
        key,
      );
      assert.deepEqual(
        db
          .prepare(
            "SELECT name FROM names_fts_entries WHERE entity_kind = 'item' AND entity_id = ?",
          )
          .get(item_id),
        searchable ? { name: `Title ${key}` } : undefined,
        key,
      );
      assertNoOrphanSearchRows(db, key);
    };

    for (const revision of ['original', 'revised']) {
      for (const { name, tier, status } of cases) {
        await importRevision(name, revision, tier, status);
      }
    }
    // End two previously indexed items as well as importing items that start ended.
    await importRevision('private', 'ended', LEVEL_SECRET, 'live');
    await importRevision('secure', 'ended', LEVEL_SECURE, 'deleted');
  });
});

test('settled import preserves the exact carried vector bytes', async () => {
  await withImportStore(async ({ db, importItem }) => {
    const body = 'A passage with a carried vector';
    const piece = { ...chunk('carried', body), id: 'chunk-carried' };
    const values = new Float32Array([42, -0, -0.75, 0.125, 99]);
    const embedding = new Uint8Array(values.buffer).subarray(4, 16);
    const expected = embedding.slice();
    const { item_id } = await importItem({
      body_text: body,
      body_hash: 'carried-body-hash',
      screened_hash: 'carried-body-hash',
      chunks: [{ ...piece, embedding, embedding_dim: 3 }],
    });
    const row = db
      .prepare('SELECT embedding FROM chunks WHERE item_id = ? AND id = ?')
      .get<{ embedding: Uint8Array | null }>(item_id, piece.id);
    assert.ok(row?.embedding instanceof Uint8Array, 'the imported piece must carry a vector BLOB');
    assert.deepEqual(Uint8Array.from(row.embedding), expected);
  });
});
