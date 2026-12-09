import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

// Audit the actual migrated database. Scoped reads deliberately hide Secret content,
// including content that could be left behind by a broken writer or stale index.
export function inspectDb(dataDir: string) {
  const db = new Database(join(dataDir, 'olympus.db'), { readonly: true });
  try {
    return {
      items: db
        .query<
          {
            id: string;
            account_id: string;
            source: string;
            external_id: string;
            tier: number;
            status: string;
            title: string | null;
            body_text: string | null;
            body_hash: string | null;
            metadata_json: string;
            extract_status: string;
            extract_error: string | null;
            parent_item_id: string | null;
          },
          []
        >(
          `SELECT id, account_id, source, external_id, tier, status, title, body_text, body_hash,
                metadata_json, extract_status, extract_error, parent_item_id FROM items ORDER BY id`,
        )
        .all(),
      chunks: db
        .query<
          {
            item_id: string;
            text: string;
            embedding: Uint8Array | null;
            index_version: string;
          },
          []
        >(
          'SELECT item_id, text, embedding, index_version FROM chunks ORDER BY item_id, chunk_index',
        )
        .all(),
      members: db
        .query<{ item_id: string }, []>('SELECT item_id FROM chunk_members ORDER BY item_id')
        .all(),
      fts: db.query<{ n: number }, []>('SELECT count(*) AS n FROM chunks_fts_docsize').get()!.n,
      itemNames: db
        .query<{ entity_id: string }, []>(
          "SELECT entity_id FROM names_fts_entries WHERE entity_kind = 'item' ORDER BY entity_id",
        )
        .all(),
    };
  } finally {
    db.close();
  }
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
  const db = new Database(join(dataDir, 'olympus.db'), { readonly: true });
  const sha = createHash('sha256');
  try {
    const statements = [
      'SELECT id, source, part, external_id, tier, tier_source, status, title, body_text, body_hash, extract_status, extract_error, metadata_json, parent_item_id FROM items ORDER BY id',
      'SELECT item_id, last_item_id, chunk_index, text, text_hash, hex(embedding), index_version FROM chunks ORDER BY item_id, last_item_id, chunk_index',
      'SELECT item_id, chunk_id FROM chunk_members ORDER BY item_id, chunk_id',
      'SELECT target_kind, target_id, rule_kind, tier, value_json FROM owner_rules ORDER BY target_kind, target_id, rule_kind',
      'SELECT id, display_name, is_owner, is_exchanged FROM people ORDER BY id',
      'SELECT person_id, kind, value_norm, source FROM identities ORDER BY kind, value_norm, source',
    ];
    for (const sql of statements) {
      sha.update(sql);
      for (const row of db.query(sql).iterate()) sha.update(JSON.stringify(row) + '\n');
    }
    const items = db.query<{ n: number }, []>('SELECT count(*) AS n FROM items').get()!.n;
    return { items, digest: sha.digest('hex') };
  } finally {
    db.close();
  }
}
