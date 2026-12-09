// Exact float32 VectorIndex ranking engine (Plan 3.4, M0 test 2 seam, Wall 2, Amendment 9).
// Pure in-memory ranking only: never reads or writes SQLite. The Store owns persistence and
// updates this engine strictly after SQLite transaction commit.

import type {
  VectorEntry,
  VectorIndex,
  VectorIndexStats,
  VectorSearchFilter,
  VectorSearchHit,
} from '../contracts/vector-index.ts';
import { LEVEL_SECRET } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { toUint8Array } from './helpers.ts';

export interface VectorOps {
  readonly deletedChunkIds: string[];
  readonly deletedItemIds: string[];
  readonly upserted: VectorEntry[];
}

export const createVectorOps = (): VectorOps => ({
  deletedChunkIds: [],
  deletedItemIds: [],
  upserted: [],
});

interface StoredVector {
  readonly chunkId: string;
  readonly itemId: string;
  readonly indexVersion: string;
  readonly vector: Float32Array;
  readonly norm: number;
}

const l2Norm = (v: Float32Array): number => {
  let sum = 0;
  for (let i = 0; i < v.length; i += 1) sum += v[i]! * v[i]!;
  return Math.sqrt(sum);
};

const dot = (a: Float32Array, b: Float32Array): number => {
  let sum = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) sum += a[i]! * b[i]!;
  return sum;
};

export class ExactFloat32VectorIndex {
  readonly #byChunk = new Map<string, StoredVector>();
  readonly #byItem = new Map<string, Set<string>>();

  loadFromDatabase(db: SqliteDatabase): void {
    const rows = db
      .prepare(
        `SELECT c.id, c.item_id, c.embedding, c.index_version
         FROM chunks c
         JOIN chunk_effective_levels cel ON cel.chunk_id = c.id
         WHERE c.embedding IS NOT NULL AND cel.is_live = 1 AND cel.effective_tier != ?`,
        'vec_load',
      )
      .all<{
        id: string;
        item_id: string;
        embedding: unknown;
        index_version: string;
      }>(LEVEL_SECRET);
    for (const row of rows) {
      const bytes = toUint8Array(row.embedding);
      if (!bytes || bytes.byteLength < Float32Array.BYTES_PER_ELEMENT) continue;
      const vector = new Float32Array(
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      );
      this.#put({
        chunk_id: row.id,
        item_id: row.item_id,
        vector,
        index_version: row.index_version,
      });
    }
  }

  #put(entry: VectorEntry): void {
    const prev = this.#byChunk.get(entry.chunk_id);
    if (prev && prev.itemId !== entry.item_id) {
      const old = this.#byItem.get(prev.itemId);
      old?.delete(entry.chunk_id);
      if (old?.size === 0) this.#byItem.delete(prev.itemId);
    }
    const copy = new Float32Array(entry.vector);
    this.#byChunk.set(entry.chunk_id, {
      chunkId: entry.chunk_id,
      itemId: entry.item_id,
      indexVersion: entry.index_version,
      vector: copy,
      norm: l2Norm(copy),
    });
    const set = this.#byItem.get(entry.item_id);
    if (set) set.add(entry.chunk_id);
    else this.#byItem.set(entry.item_id, new Set([entry.chunk_id]));
  }

  #delItems(itemIds: readonly string[]): number {
    let removed = 0;
    for (const id of itemIds) {
      const chunkIds = this.#byItem.get(id);
      if (!chunkIds) continue;
      for (const cid of chunkIds) {
        if (this.#byChunk.delete(cid)) removed += 1;
      }
      this.#byItem.delete(id);
    }
    return removed;
  }

  #delChunks(chunkIds: readonly string[]): number {
    let removed = 0;
    for (const cid of chunkIds) {
      const existing = this.#byChunk.get(cid);
      if (!existing) continue;
      this.#byChunk.delete(cid);
      const set = this.#byItem.get(existing.itemId);
      set?.delete(cid);
      if (set?.size === 0) this.#byItem.delete(existing.itemId);
      removed += 1;
    }
    return removed;
  }

  applyPostCommit(ops: VectorOps): void {
    if (ops.deletedChunkIds.length > 0) this.#delChunks(ops.deletedChunkIds);
    if (ops.deletedItemIds.length > 0) this.#delItems(ops.deletedItemIds);
    for (const entry of ops.upserted) this.#put(entry);
  }

  searchSync(
    queryVector: Float32Array,
    limit: number,
    filter?: VectorSearchFilter,
  ): readonly VectorSearchHit[] {
    const allowed = filter?.allowed_item_ids;
    if (limit <= 0 || this.#byChunk.size === 0 || allowed?.size === 0) return [];
    const qNorm = l2Norm(queryVector);
    const reqVersion = filter?.index_version;
    const scored: VectorSearchHit[] = [];

    const visit = (entry: StoredVector): void => {
      if (reqVersion !== undefined && entry.indexVersion !== reqVersion) return;
      if (allowed && !allowed.has(entry.itemId)) return;
      const denom = qNorm * entry.norm;
      scored.push({
        chunk_id: entry.chunkId,
        item_id: entry.itemId,
        score: denom > 0 ? dot(queryVector, entry.vector) / denom : 0,
      });
    };

    if (allowed && allowed.size < this.#byItem.size) {
      for (const itemId of allowed) {
        for (const cid of this.#byItem.get(itemId) ?? []) {
          const entry = this.#byChunk.get(cid);
          if (entry) visit(entry);
        }
      }
    } else {
      for (const entry of this.#byChunk.values()) visit(entry);
    }

    scored.sort((a, b) =>
      b.score !== a.score ? b.score - a.score : a.chunk_id.localeCompare(b.chunk_id),
    );
    return scored.slice(0, limit);
  }

  asVectorIndex(): VectorIndex {
    return Object.freeze({
      name: 'exact-float32',
      upsert: async (entries: readonly VectorEntry[]): Promise<void> => {
        for (const entry of entries) this.#put(entry);
      },
      deleteByItemIds: async (itemIds: readonly string[]): Promise<number> =>
        this.#delItems(itemIds),
      deleteByChunkIds: async (chunkIds: readonly string[]): Promise<number> =>
        this.#delChunks(chunkIds),
      search: async (
        queryVector: Float32Array,
        limit: number,
        filter?: VectorSearchFilter,
      ): Promise<readonly VectorSearchHit[]> => this.searchSync(queryVector, limit, filter),
      stats: async (): Promise<VectorIndexStats> => {
        let dim: number | null = null;
        let indexVersion: string | null = null;
        let bytes = 0;
        for (const entry of this.#byChunk.values()) {
          dim ??= entry.vector.length;
          indexVersion ??= entry.indexVersion;
          bytes += entry.vector.byteLength;
        }
        return {
          count: this.#byChunk.size,
          dim,
          index_version: indexVersion,
          estimated_bytes: bytes,
        };
      },
      clear: async (): Promise<void> => {
        this.#byChunk.clear();
        this.#byItem.clear();
      },
    });
  }
}

export const createExactFloat32VectorIndex = (): VectorIndex =>
  new ExactFloat32VectorIndex().asVectorIndex();
