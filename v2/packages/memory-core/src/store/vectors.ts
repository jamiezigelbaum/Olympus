// Exact float32 VectorIndex implementation (Plan 3.4, M0 test 2 baseline arm).
// Pre-filters by allowed_item_ids and index_version before ranking for 100% recall at any selectivity.

import type { VectorEntry, VectorIndex, VectorIndexStats, VectorSearchFilter, VectorSearchHit } from '../contracts/vector-index.ts';
import { LEVEL_SECRET } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { placeholders } from './filters.ts';
import { toUint8Array } from './helpers.ts';

interface StoredVector {
  readonly chunkId: string;
  readonly itemId: string;
  readonly indexVersion: string;
  readonly vector: Float32Array;
  readonly norm: number;
}

const l2Norm = (v: Float32Array): number => {
  let s = 0;
  for (let i = 0; i < v.length; i += 1) s += v[i]! * v[i]!;
  return Math.sqrt(s);
};
const dot = (a: Float32Array, b: Float32Array): number => {
  let s = 0;
  for (let i = 0, n = Math.min(a.length, b.length); i < n; i += 1) s += a[i]! * b[i]!;
  return s;
};

export class ExactFloat32VectorIndex implements VectorIndex {
  readonly name = 'exact-float32';
  readonly #byChunk = new Map<string, StoredVector>();
  readonly #byItem = new Map<string, Set<string>>();
  readonly #db?: SqliteDatabase;

  constructor(db?: SqliteDatabase) {
    this.#db = db;
    if (db) this.reloadFromDatabase();
  }

  reloadFromDatabase(): void {
    if (!this.#db) return;
    this.#byChunk.clear();
    this.#byItem.clear();
    const rows = this.#db
      .prepare(`SELECT c.id, c.item_id, c.embedding, c.index_version FROM chunks c JOIN items i ON i.id = c.item_id WHERE c.embedding IS NOT NULL AND i.status = 'live' AND i.tier != ?`, 'vec_load')
      .all<{ id: string; item_id: string; embedding: unknown; index_version: string }>(LEVEL_SECRET);
    for (const r of rows) {
      const bytes = toUint8Array(r.embedding);
      if (!bytes || bytes.byteLength < Float32Array.BYTES_PER_ELEMENT) continue;
      this.putMemory({ chunk_id: r.id, item_id: r.item_id, vector: new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), index_version: r.index_version });
    }
  }

  putMemory(e: VectorEntry): void {
    const prev = this.#byChunk.get(e.chunk_id);
    if (prev && prev.itemId !== e.item_id) {
      const old = this.#byItem.get(prev.itemId);
      old?.delete(e.chunk_id);
      if (old?.size === 0) this.#byItem.delete(prev.itemId);
    }
    const copy = new Float32Array(e.vector);
    this.#byChunk.set(e.chunk_id, { chunkId: e.chunk_id, itemId: e.item_id, indexVersion: e.index_version, vector: copy, norm: l2Norm(copy) });
    const set = this.#byItem.get(e.item_id);
    if (set) set.add(e.chunk_id);
    else this.#byItem.set(e.item_id, new Set([e.chunk_id]));
  }

  deleteMemoryByItemIds(itemIds: readonly string[]): number {
    let removed = 0;
    for (const id of itemIds) {
      const cids = this.#byItem.get(id);
      if (!cids) continue;
      for (const cid of cids) if (this.#byChunk.delete(cid)) removed += 1;
      this.#byItem.delete(id);
    }
    return removed;
  }

  async upsert(entries: readonly VectorEntry[]): Promise<void> {
    if (!entries.length) return;
    if (this.#db) {
      const st = this.#db.prepare('UPDATE chunks SET embedding = ?, embedding_dim = ?, index_version = ? WHERE id = ?', 'vec_upsert');
      this.#db.transaction(() => {
        for (const e of entries) st.run(new Uint8Array(e.vector.buffer, e.vector.byteOffset, e.vector.byteLength), e.vector.length, e.index_version, e.chunk_id);
      })();
    }
    for (const e of entries) this.putMemory(e);
  }

  async deleteByItemIds(itemIds: readonly string[]): Promise<number> {
    if (!itemIds.length) return 0;
    this.#db?.prepare(`UPDATE chunks SET embedding = NULL, embedding_dim = NULL WHERE item_id IN (${placeholders(itemIds.length)})`, 'vec_del_items').run(...itemIds);
    return this.deleteMemoryByItemIds(itemIds);
  }

  async deleteByChunkIds(chunkIds: readonly string[]): Promise<number> {
    if (!chunkIds.length) return 0;
    this.#db?.prepare(`UPDATE chunks SET embedding = NULL, embedding_dim = NULL WHERE id IN (${placeholders(chunkIds.length)})`, 'vec_del_chunks').run(...chunkIds);
    let removed = 0;
    for (const cid of chunkIds) {
      const e = this.#byChunk.get(cid);
      if (!e) continue;
      this.#byChunk.delete(cid);
      const set = this.#byItem.get(e.itemId);
      set?.delete(cid);
      if (set?.size === 0) this.#byItem.delete(e.itemId);
      removed += 1;
    }
    return removed;
  }

  async search(queryVector: Float32Array, limit: number, filter?: VectorSearchFilter): Promise<readonly VectorSearchHit[]> {
    const allowed = filter?.allowed_item_ids;
    if (limit <= 0 || !this.#byChunk.size || allowed?.size === 0) return [];
    const qNorm = l2Norm(queryVector);
    const reqVer = filter?.index_version;
    const scored: VectorSearchHit[] = [];
    const visit = (e: StoredVector): void => {
      if (reqVer !== undefined && e.indexVersion !== reqVer) return;
      const d = qNorm * e.norm;
      scored.push({ chunk_id: e.chunkId, item_id: e.itemId, score: d > 0 ? dot(queryVector, e.vector) / d : 0 });
    };
    if (allowed && allowed.size < this.#byItem.size) {
      for (const id of allowed) for (const cid of this.#byItem.get(id) ?? []) { const e = this.#byChunk.get(cid); if (e) visit(e); }
    } else {
      for (const e of this.#byChunk.values()) if (!allowed || allowed.has(e.itemId)) visit(e);
    }
    scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.chunk_id.localeCompare(b.chunk_id)));
    return scored.slice(0, limit);
  }

  async stats(): Promise<VectorIndexStats> {
    let dim: number | null = null;
    let indexVersion: string | null = null;
    let bytes = 0;
    for (const e of this.#byChunk.values()) {
      dim ??= e.vector.length;
      indexVersion ??= e.indexVersion;
      bytes += e.vector.byteLength;
    }
    return { count: this.#byChunk.size, dim, index_version: indexVersion, estimated_bytes: bytes };
  }

  async clear(): Promise<void> {
    this.#db?.prepare('UPDATE chunks SET embedding = NULL, embedding_dim = NULL WHERE embedding IS NOT NULL', 'vec_clear').run();
    this.#byChunk.clear();
    this.#byItem.clear();
  }
}

export const createExactFloat32VectorIndex = (db?: SqliteDatabase): ExactFloat32VectorIndex => new ExactFloat32VectorIndex(db);
