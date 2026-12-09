// Opens the store's own SQLite file by path, like the existing store tests. This fixture is the
// only place that plants broken ended rows. Call it only on a store in a test's temporary folder.

import { join } from 'node:path';
// @ts-ignore Bun's built-in SQLite types are not installed in this package.
import { Database } from 'bun:sqlite';
import type { ImportedItemInspection } from '../../src/contracts/store-types.ts';
import { LEVEL_SECRET } from '../../src/types.ts';

export type EndedRowFault = keyof ImportedItemInspection['holds'];

export function plantBrokenEndedRow(
  dataDir: string,
  itemId: string,
  fault: EndedRowFault,
  dbFilename = 'olympus.db',
): void {
  const db = new Database(join(dataDir, dbFilename), { readwrite: true, create: false });
  try {
    db.transaction(() => {
      const ended = db.prepare(
        "SELECT 1 FROM items WHERE id = ? AND (tier = ? OR status = 'deleted')",
      );
      if (!ended.get(itemId, LEVEL_SECRET)) throw new Error('Expected an ended fixture item');
      switch (fault) {
        case 'text':
          db.prepare('UPDATE items SET body_text = ? WHERE id = ?').run(
            'Synthetic retained text',
            itemId,
          );
          break;
        case 'pieces':
        case 'vectors': {
          const pieceId = `broken-piece-${itemId}`;
          const embedding =
            fault === 'vectors' ? new Uint8Array(new Float32Array([1, 0]).buffer) : null;
          db.prepare(
            `INSERT INTO chunks
               (id, item_id, chunk_index, text, text_hash, index_version, created_at,
                embedding, embedding_dim)
             VALUES (?, ?, 0, '', ?, 'fixture-index', 0, ?, ?)`,
          ).run(pieceId, itemId, 'fixture-piece-hash', embedding, embedding ? 2 : null);
          db.prepare('INSERT INTO chunk_members (chunk_id, item_id) VALUES (?, ?)').run(
            pieceId,
            itemId,
          );
          // Remove the full-text entry created by the chunk insert trigger.
          db.prepare(
            `INSERT INTO chunks_fts (chunks_fts, rowid, text, heading)
             SELECT 'delete', rowid, text, '' FROM chunks WHERE id = ?`,
          ).run(pieceId);
          break;
        }
        case 'search_rows':
          db.prepare(
            `INSERT INTO names_fts_entries (entity_kind, entity_id, target_id, name)
             VALUES ('item', ?, ?, 'Synthetic retained name')`,
          ).run(itemId, itemId);
          break;
      }
    })();
  } finally {
    db.close();
  }
}

interface Statement {
  all(...args: unknown[]): unknown;
  get(...args: unknown[]): unknown;
  iterate(...args: unknown[]): unknown;
}

/** Count SQLite reads on statements prepared by the real store, including cached statements. */
export async function withStoreReadCount<T>(
  dbPath: string,
  run: (readCount: () => number) => Promise<T>,
): Promise<T> {
  const prepare = Database.prototype.prepare;
  let reads = 0;
  Database.prototype.prepare = function (this: { readonly filename: string }, sql: string) {
    const statement: Statement = prepare.call(this, sql);
    if (this.filename !== dbPath) return statement;
    for (const method of ['all', 'get', 'iterate'] as const) {
      const read = statement[method];
      statement[method] = (...args) => {
        reads += 1;
        return read.apply(statement, args);
      };
    }
    return statement;
  };
  try {
    return await run(() => reads);
  } finally {
    Database.prototype.prepare = prepare;
  }
}
