import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  createElevatedReadScope,
  DEFAULT_LIMITS,
  type Chunk,
  type Item,
  LEVEL_RESERVED_LOCAL,
  LEVEL_SECRET,
  type Store,
} from '@olympus/memory-core';
import { createScriptedSecretScreen } from '@olympus/memory-core/conformance/store';
import { realStore } from './write-door-fixtures.ts';

export const evidenceScope = createElevatedReadScope({
  maxLevel: LEVEL_RESERVED_LOCAL,
  callerId: 'l14-test',
  reason: 'Inspect the made-up migration fixture at every readable level',
});

export async function withEvidenceStore<T>(dataDir: string, read: (store: Store) => Promise<T>) {
  const store = await (await realStore())(dataDir, {
    limits: DEFAULT_LIMITS,
    secretScreen: createScriptedSecretScreen(),
    readonly: true,
  });
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}

function itemFields(item: Item) {
  const {
    id,
    account_id,
    source,
    part,
    external_id,
    tier,
    tier_source,
    status,
    title,
    body_text,
    body_hash,
    metadata_json,
    extract_status,
    extract_error,
    parent_item_id,
  } = item;
  return {
    id,
    account_id,
    source,
    part,
    external_id,
    tier,
    tier_source,
    status,
    title,
    body_text,
    body_hash,
    metadata_json,
    extract_status,
    extract_error,
    parent_item_id,
  };
}

async function readItems(store: Store, db: Database) {
  const items: ReturnType<typeof itemFields>[] = [];
  let cursor: string | undefined;
  do {
    const page = await store.listItems(evidenceScope, {
      limit: DEFAULT_LIMITS.LIST_MAX_LIMIT,
      cursor,
    });
    for (const item of page.items) {
      if (item.tier !== LEVEL_SECRET && item.status === 'live') items.push(itemFields(item));
    }
    cursor = page.next_cursor ?? undefined;
  } while (cursor !== undefined);

  // The scoped door omits tombstones. Read their stored fields to detect retained
  // content even if the scope would mask it, and to include deleted items in replay.
  const hidden = db
    .query<ReturnType<typeof itemFields>, [number]>(
      `SELECT id, account_id, source, part, external_id, tier, tier_source, status, title,
            body_text, body_hash, metadata_json, extract_status, extract_error, parent_item_id
     FROM items WHERE tier = ? OR status <> 'live'`,
    )
    .all(LEVEL_SECRET);
  items.push(...hidden.map(itemFields));
  const physicalCount = db.query<{ n: number }, []>('SELECT count(*) AS n FROM items').get()!.n;
  assert.equal(items.length, physicalCount, 'item evidence covers every row');
  assert.equal(
    new Set(items.map(({ id }) => id)).size,
    items.length,
    'item evidence has no repeats',
  );
  return items.sort((a, b) => a.id.localeCompare(b.id));
}

function chunkFields(chunk: Chunk) {
  const { item_id, last_item_id, chunk_index, text, text_hash, index_version } = chunk;
  return { item_id, last_item_id, chunk_index, text, text_hash, index_version };
}

async function readChunks(store: Store, db: Database) {
  // There is no physical chunk inventory or vector-byte door. Keys and offsets
  // also let the probe seek a narrower window when a scoped read reaches its cap.
  type StoredChunk = Pick<Chunk, 'id' | 'item_id' | 'start_char' | 'end_char' | 'embedding'>;
  const inventory: StoredChunk[] = db
    .query<StoredChunk, []>(
      `SELECT id, item_id, start_char, end_char, embedding
       FROM chunks ORDER BY item_id, last_item_id, chunk_index`,
    )
    .all();
  const limit = DEFAULT_LIMITS.LIST_MAX_LIMIT;
  const visible = new Map<string, Chunk>();
  const capped = new Set<string>();
  for (const itemId of new Set(inventory.map(({ item_id }) => item_id))) {
    const chunks = await store.getChunksForItem(evidenceScope, itemId, { limit });
    for (const chunk of chunks) visible.set(chunk.id, chunk);
    if (chunks.length === limit) capped.add(itemId);
  }
  for (const { id, item_id, start_char, end_char } of inventory) {
    if (visible.has(id) || !capped.has(item_id) || end_char <= start_char) continue;
    const chunks = await store.getChunksForItem(evidenceScope, item_id, {
      from_char: start_char,
      to_char: end_char,
      limit,
    });
    for (const chunk of chunks) visible.set(chunk.id, chunk);
  }
  // Secret, non-overlapping, or still-capped rows can only be checked by key.
  const unreadableChunk = db.query<ReturnType<typeof chunkFields>, [string]>(
    'SELECT item_id, last_item_id, chunk_index, text, text_hash, index_version FROM chunks WHERE id = ?',
  );
  return inventory.map(({ id, embedding }) => {
    const chunk = visible.get(id);
    const fields: ReturnType<typeof chunkFields> = chunk
      ? chunkFields(chunk)
      : unreadableChunk.get(id)!;
    return { ...fields, embedding };
  });
}

async function inspect<T>(dataDir: string, read: (store: Store, db: Database) => Promise<T>) {
  return withEvidenceStore(dataDir, async (store) => {
    const db = new Database(join(dataDir, 'olympus.db'), { readonly: true });
    try {
      return await read(store, db);
    } finally {
      db.close();
    }
  });
}

function readMembership(db: Database) {
  return db
    .query<{ item_id: string; chunk_id: string }, []>(
      'SELECT item_id, chunk_id FROM chunk_members ORDER BY item_id, chunk_id',
    )
    .all();
}

export function inspectDb(dataDir: string) {
  return inspect<{
    items: Awaited<ReturnType<typeof readItems>>;
    chunks: Awaited<ReturnType<typeof readChunks>>;
    members: { item_id: string }[];
    fts: number;
    itemNames: { entity_id: string }[];
  }>(dataDir, async (store, db) => ({
    items: await readItems(store, db),
    chunks: await readChunks(store, db),
    // Searches suppress Secret and orphan entries. These queries check physical
    // absence, including rows that can never be returned by an FTS or name query.
    members: readMembership(db),
    fts: db.query<{ n: number }, []>('SELECT count(*) AS n FROM chunks_fts_docsize').get()!.n,
    itemNames: db
      .query<{ entity_id: string }, []>(
        "SELECT entity_id FROM names_fts_entries WHERE entity_kind = 'item' ORDER BY entity_id",
      )
      .all(),
  }));
}

export function corrupt(
  dataDir: string,
  id: string,
  fault: 'level' | 'missing' | 'secret_content' | 'secret_chunk' | 'secret_vector' | 'secret_fts',
) {
  const db = new Database(join(dataDir, 'olympus.db'));
  try {
    switch (fault) {
      case 'level':
        db.query('UPDATE items SET tier = 0 WHERE id = ?').run(id);
        break;
      case 'missing':
        db.query('PRAGMA foreign_keys = ON').run();
        db.query('DELETE FROM items WHERE id = ?').run(id);
        break;
      case 'secret_content':
        db.query('UPDATE items SET body_text = ? WHERE id = ?').run('fabricated secret body', id);
        break;
      case 'secret_chunk':
      case 'secret_vector':
        db.query(`INSERT INTO chunks
          (id, item_id, chunk_index, text, text_hash, embedding, index_version, created_at)
          VALUES (?, ?, 0, ?, ?, ?, ?, 0)`).run(
          'fixture-corrupt-chunk',
          id,
          'fabricated secret body',
          'fixture-hash',
          fault === 'secret_vector' ? Buffer.from(new Float32Array([1]).buffer) : null,
          'fixture-version',
        );
        break;
      case 'secret_fts':
        db.query(`INSERT INTO names_fts_entries (entity_kind, entity_id, target_id, name)
          VALUES ('item', ?, ?, ?)`).run(id, id, 'fabricated secret body');
        break;
    }
  } finally {
    db.close();
  }
}

export function snapshotDigest(dataDir: string) {
  return inspect(dataDir, async (store, db) => {
    const sha = createHash('sha256');
    function hashRows(label: string, rows: Iterable<unknown>) {
      sha.update(label + '\n');
      for (const row of rows) sha.update(JSON.stringify(row) + '\n');
    }

    const items = await readItems(store, db);
    hashRows(
      'items',
      items.map(({ account_id: _accountId, ...fields }) => fields),
    );
    hashRows(
      'chunks',
      (await readChunks(store, db)).map(({ embedding, ...fields }) => ({
        ...fields,
        embedding: embedding === null ? '' : Buffer.from(embedding).toString('hex'),
      })),
    );
    hashRows('chunk members', readMembership(db));
    hashRows(
      'owner rules',
      (await store.listOwnerRules())
        .map(({ target_kind, target_id, rule_kind, tier, value_json }) =>
          JSON.stringify([target_kind, target_id, rule_kind, tier, value_json]),
        )
        .sort(),
    );

    // People search is bounded and has no cursor. Enumerate keys only, then use
    // the per-person door for the actual person and identity evidence.
    const personIds = db.query<{ id: string }, []>('SELECT id FROM people ORDER BY id').all();
    const identities = [];
    for (const { id } of personIds) {
      const row = await store.getPersonWithIdentities(id);
      assert.ok(row, id);
      const { display_name, is_owner, is_exchanged } = row.person;
      hashRows('person', [[id, display_name, is_owner, is_exchanged]]);
      identities.push(
        ...row.identities.map(({ person_id, kind, value_norm, source }) =>
          JSON.stringify([person_id, kind, value_norm, source]),
        ),
      );
    }
    const identityCount = db
      .query<{ n: number }, []>('SELECT count(*) AS n FROM identities')
      .get()!.n;
    assert.equal(identities.length, identityCount, 'identity evidence covers every row');
    hashRows('identities', identities.sort());
    return { items: items.length, digest: sha.digest('hex') };
  });
}
