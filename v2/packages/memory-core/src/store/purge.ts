// Shared Secret and non-live derived-data purge and WAL checkpoint (Plan 3.2, P10, R8).
// Deletes every chunk (single-item or chat stretch) holding any purged item, drops vectors,
// clears work_failures, and returns media_sha256s with no remaining chunk references.

import type { SqliteDatabase } from './driver.ts';
import type { VectorOps } from './vectors.ts';

export interface PurgeResult {
  readonly hadChunks: boolean;
  readonly released: string[];
}

export function purgeDerivedForItems(
  db: SqliteDatabase,
  itemIds: readonly string[],
  vectorOps: VectorOps,
): PurgeResult {
  if (!itemIds.length) return { hadChunks: false, released: [] };
  const metaSt = db.prepare(
    'SELECT conversation_id, COALESCE(authored_at, saved_at) AS ts FROM items WHERE id = ?',
    'purge_meta',
  );
  const directSt = db.prepare(
    'SELECT id, media_sha256 FROM chunks WHERE item_id = ? OR last_item_id = ?',
    'purge_direct',
  );
  const stretchSt = db.prepare(
    `SELECT DISTINCT c.id, c.media_sha256 FROM chunks c
     WHERE c.item_id = ? OR c.last_item_id = ? OR (
       c.last_item_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM items i1 JOIN items i2 ON i2.id = c.last_item_id
         WHERE i1.id = c.item_id AND i1.conversation_id = ? AND i2.conversation_id = ?
           AND (
             ((?, ?) BETWEEN (COALESCE(i1.authored_at, i1.saved_at), i1.id)
                         AND (COALESCE(i2.authored_at, i2.saved_at), i2.id))
             OR ((?, ?) BETWEEN (COALESCE(i2.authored_at, i2.saved_at), i2.id)
                            AND (COALESCE(i1.authored_at, i1.saved_at), i1.id))
           )
       )
     )`,
    'purge_stretch',
  );
  const chunkIds = new Set<string>();
  const shas = new Set<string>();
  for (const id of itemIds) {
    const m = metaSt.get<{ conversation_id: string | null; ts: number }>(id);
    const rows = m?.conversation_id
      ? stretchSt.all<{ id: string; media_sha256: string | null }>(
          id, id, m.conversation_id, m.conversation_id, m.ts, id, m.ts, id,
        )
      : directSt.all<{ id: string; media_sha256: string | null }>(id, id);
    for (const r of rows) {
      chunkIds.add(r.id);
      if (r.media_sha256) shas.add(r.media_sha256);
    }
  }
  const delCh = db.prepare('DELETE FROM chunks WHERE id = ?', 'purge_del_ch');
  for (const cid of chunkIds) {
    delCh.run(cid);
    vectorOps.deletedChunkIds.push(cid);
  }
  const delWf = db.prepare('DELETE FROM work_failures WHERE item_id = ?', 'purge_del_wf');
  for (const id of itemIds) {
    delWf.run(id);
    vectorOps.deletedItemIds.push(id);
  }
  const ref = shas.size
    ? db.prepare('SELECT 1 FROM chunks WHERE media_sha256 = ? LIMIT 1', 'purge_ref')
    : null;
  return {
    hadChunks: chunkIds.size > 0,
    released: ref ? [...shas].filter((s) => !ref.get(s)) : [],
  };
}

export function checkpointAfterSecretPurge(db: SqliteDatabase): void {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // Another reader holds a snapshot; the next checkpoint scrubs the WAL.
  }
}
