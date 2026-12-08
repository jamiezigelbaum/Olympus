// VectorIndex contract (Plan 3.4, M0 test 2 seam, L0 Amendment 9).
// Interfaces only. First implementation: exact float32 scan (`memory-core/src/store/vectors.ts`).
//
// Engine used inside the store (`memory-core/src/store/`) only:
// - No package outside `memory-core/src/store/` holds a `VectorIndex`.
// - Embeddings are written only with their chunks through the Store's chunk write.
// - Scoped callers search vectors exclusively through `Store.searchVectors(scope, query)`.

export interface VectorEntry {
  readonly chunk_id: string;
  readonly item_id: string;
  readonly vector: Float32Array;
  readonly index_version: string;
}

export interface VectorSearchFilter {
  /** Restrict search to chunks belonging to these scoped/filtered item IDs. */
  readonly allowed_item_ids?: ReadonlySet<string>;
  readonly index_version?: string;
}

export interface VectorSearchHit {
  readonly chunk_id: string;
  readonly item_id: string;
  readonly score: number;
}

export interface VectorIndexStats {
  readonly count: number;
  readonly dim: number | null;
  readonly index_version: string | null;
  readonly estimated_bytes: number;
}

export interface VectorIndex {
  readonly name: string;
  upsert(entries: readonly VectorEntry[]): Promise<void>;
  deleteByItemIds(itemIds: readonly string[]): Promise<number>;
  deleteByChunkIds(chunkIds: readonly string[]): Promise<number>;
  search(
    queryVector: Float32Array,
    limit: number,
    filter?: VectorSearchFilter,
  ): Promise<readonly VectorSearchHit[]>;
  stats(): Promise<VectorIndexStats>;
  clear(): Promise<void>;
}
