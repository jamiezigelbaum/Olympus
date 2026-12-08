// Exact float32 VectorIndex implementation (Plan 3.4, M0 test 2 baseline arm).
// Pre-filters by allowed_item_ids (requiring every member of a chat stretch) and index_version before ranking.

import type { VectorEntry, VectorIndex, VectorIndexStats, VectorSearchFilter, VectorSearchHit } from '../contracts/vector-index.ts';
import { LEVEL_SECRET } from '../types.ts';
import type { SqliteDatabase } from './driver.ts';
import { placeholders } from './filters.ts';
import { toUint8Array } from './helpers.ts';

export interface VectorUpsertOp { readonly entry: VectorEntry; readonly memberItemIds?: readonly string[]; }
export interface VectorOps { readonly deletedChunkIds: string[]; readonly deletedItemIds: string[]; readonly upserted: VectorUpsertOp[]; }
export const createVectorOps = (): VectorOps => ({ deletedChunkIds: [], deletedItemIds: [], upserted: [] });

interface StoredVector {
  readonly chunkId: string; readonly itemId: string; readonly memberItemIds: readonly string[];
  readonly indexVersion: string; readonly vector: Float32Array; readonly norm: number;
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

export function resolveChunkMemberItemIds(db: SqliteDatabase, itemId: string, lastItemId: string | null): string[] {
  if (!lastItemId) return [itemId];
  const rows = db.prepare(
    `SELECT DISTINCT m.id FROM items i1 JOIN items i2 ON i2.id = ? JOIN items m ON (m.id = i1.id OR m.id = i2.id OR (i1.conversation_id IS NOT NULL AND i2.conversation_id = i1.conversation_id AND m.conversation_id = i1.conversation_id AND (m.status = 'live' OR m.tier = ${LEVEL_SECRET}) AND (((COALESCE(m.authored_at, m.saved_at), m.id) BETWEEN (COALESCE(i1.authored_at, i1.saved_at), i1.id) AND (COALESCE(i2.authored_at, i2.saved_at), i2.id)) OR ((COALESCE(m.authored_at, m.saved_at), m.id) BETWEEN (COALESCE(i2.authored_at, i2.saved_at), i2.id) AND (COALESCE(i1.authored_at, i1.saved_at), i1.id))))) WHERE i1.id = ?`,
    'vec_members',
  ).all<{ id: string }>(lastItemId, itemId);
  return rows.length ? rows.map((r) => r.id) : [itemId, lastItemId];
}

export class ExactFloat32VectorIndex {
  readonly #byChunk = new Map<string, StoredVector>();
  readonly #byItem = new Map<string, Set<string>>();
  readonly #db?: SqliteDatabase;

  constructor(db?: SqliteDatabase) {
    this.#db = db;
    if (!db) return;
    const rows = db.prepare(
      `SELECT c.id, c.item_id, c.last_item_id, c.embedding, c.index_version FROM chunks c JOIN chunk_effective_levels cel ON cel.chunk_id = c.id WHERE c.embedding IS NOT NULL AND cel.is_live = 1 AND cel.effective_tier != ?`,
      'vec_load',
    ).all<{ id: string; item_id: string; last_item_id: string | null; embedding: unknown; index_version: string }>(LEVEL_SECRET);
    for (const r of rows) {
      const bytes = toUint8Array(r.embedding);
      if (!bytes || bytes.byteLength < Float32Array.BYTES_PER_ELEMENT) continue;
      const members = r.last_item_id ? resolveChunkMemberItemIds(db, r.item_id, r.last_item_id) : [r.item_id];
      this.#put({ chunk_id: r.id, item_id: r.item_id, vector: new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), index_version: r.index_version }, members);
    }
  }

  #put(e: VectorEntry, memberItemIds?: readonly string[]): void {
    const prev = this.#byChunk.get(e.chunk_id);
    if (prev && prev.itemId !== e.item_id) {
      const old = this.#byItem.get(prev.itemId);
      old?.delete(e.chunk_id);
      if (old?.size === 0) this.#byItem.delete(prev.itemId);
    }
    const copy = new Float32Array(e.vector);
    this.#byChunk.set(e.chunk_id, { chunkId: e.chunk_id, itemId: e.item_id, memberItemIds: memberItemIds?.length ? memberItemIds : [e.item_id], indexVersion: e.index_version, vector: copy, norm: l2Norm(copy) });
    const set = this.#byItem.get(e.item_id);
    if (set) set.add(e.chunk_id);
    else this.#byItem.set(e.item_id, new Set([e.chunk_id]));
  }

  #delItems(itemIds: readonly string[]): number {
    let n = 0;
    for (const id of itemIds) {
      const cids = this.#byItem.get(id);
      if (!cids) continue;
      for (const cid of cids) if (this.#byChunk.delete(cid)) n += 1;
      this.#byItem.delete(id);
    }
    return n;
  }

  #delChunks(chunkIds: readonly string[]): number {
    let n = 0;
    for (const cid of chunkIds) {
      const e = this.#byChunk.get(cid);
      if (!e) continue;
      this.#byChunk.delete(cid);
      const set = this.#byItem.get(e.itemId);
      set?.delete(cid);
      if (set?.size === 0) this.#byItem.delete(e.itemId);
      n += 1;
    }
    return n;
  }

  applyPostCommit(ops: VectorOps): void {
    if (ops.deletedChunkIds.length) this.#delChunks(ops.deletedChunkIds);
    if (ops.deletedItemIds.length) this.#delItems(ops.deletedItemIds);
    for (const u of ops.upserted) this.#put(u.entry, u.memberItemIds);
  }

  asVectorIndex(): VectorIndex {
    return Object.freeze({
      name: 'exact-float32',
      upsert: async (entries: readonly VectorEntry[]): Promise<void> => {
        if (!entries.length) return;
        const resolved: VectorUpsertOp[] = [];
        if (this.#db) {
          const st = this.#db.prepare('UPDATE chunks SET embedding = ?, embedding_dim = ?, index_version = ? WHERE id = ?', 'vec_upsert');
          const chk = this.#db.prepare('SELECT is_live, effective_tier, item_id, last_item_id FROM chunk_effective_levels WHERE chunk_id = ?', 'vec_chk');
          this.#db.transaction(() => {
            for (const e of entries) {
              st.run(new Uint8Array(e.vector.buffer, e.vector.byteOffset, e.vector.byteLength), e.vector.length, e.index_version, e.chunk_id);
              const meta = chk.get<{ is_live: number; effective_tier: number; item_id: string; last_item_id: string | null }>(e.chunk_id);
              if (!meta || (meta.is_live === 1 && meta.effective_tier !== LEVEL_SECRET)) {
                resolved.push({ entry: e, memberItemIds: meta?.last_item_id ? resolveChunkMemberItemIds(this.#db!, meta.item_id, meta.last_item_id) : [e.item_id] });
              }
            }
          })();
        } else for (const e of entries) resolved.push({ entry: e });
        for (const r of resolved) this.#put(r.entry, r.memberItemIds);
      },
      deleteByItemIds: async (itemIds: readonly string[]): Promise<number> => {
        if (!itemIds.length) return 0;
        this.#db?.transaction(() => { this.#db!.prepare(`UPDATE chunks SET embedding = NULL, embedding_dim = NULL WHERE item_id IN (${placeholders(itemIds.length)})`, 'vec_del_items').run(...itemIds); })();
        return this.#delItems(itemIds);
      },
      deleteByChunkIds: async (chunkIds: readonly string[]): Promise<number> => {
        if (!chunkIds.length) return 0;
        this.#db?.transaction(() => { this.#db!.prepare(`UPDATE chunks SET embedding = NULL, embedding_dim = NULL WHERE id IN (${placeholders(chunkIds.length)})`, 'vec_del_chunks').run(...chunkIds); })();
        return this.#delChunks(chunkIds);
      },
      search: async (queryVector: Float32Array, limit: number, filter?: VectorSearchFilter): Promise<readonly VectorSearchHit[]> => {
        const allowed = filter?.allowed_item_ids;
        if (limit <= 0 || !this.#byChunk.size || allowed?.size === 0) return [];
        const qNorm = l2Norm(queryVector);
        const reqVer = filter?.index_version;
        const scored: VectorSearchHit[] = [];
        const visit = (e: StoredVector): void => {
          if (reqVer !== undefined && e.indexVersion !== reqVer) return;
          if (allowed && !e.memberItemIds.every((id) => allowed.has(id))) return;
          const d = qNorm * e.norm;
          scored.push({ chunk_id: e.chunkId, item_id: e.itemId, score: d > 0 ? dot(queryVector, e.vector) / d : 0 });
        };
        if (allowed && allowed.size < this.#byItem.size) {
          for (const id of allowed) for (const cid of this.#byItem.get(id) ?? []) { const e = this.#byChunk.get(cid); if (e) visit(e); }
        } else for (const e of this.#byChunk.values()) visit(e);
        scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.chunk_id.localeCompare(b.chunk_id)));
        return scored.slice(0, limit);
      },
      stats: async (): Promise<VectorIndexStats> => {
        let dim: number | null = null;
        let indexVersion: string | null = null;
        let bytes = 0;
        for (const e of this.#byChunk.values()) { dim ??= e.vector.length; indexVersion ??= e.indexVersion; bytes += e.vector.byteLength; }
        return { count: this.#byChunk.size, dim, index_version: indexVersion, estimated_bytes: bytes };
      },
      clear: async (): Promise<void> => {
        this.#db?.transaction(() => { this.#db!.prepare('UPDATE chunks SET embedding = NULL, embedding_dim = NULL WHERE embedding IS NOT NULL', 'vec_clear').run(); })();
        this.#byChunk.clear();
        this.#byItem.clear();
      },
    });
  }
}

export const createExactFloat32VectorIndex = (): VectorIndex => new ExactFloat32VectorIndex().asVectorIndex();
