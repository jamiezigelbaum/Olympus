-- Packed 1-bit binary quantization tables for fast full-corpus vector prefiltering
-- (Stage 1: bounded SQLite scan of 256-vector packed blocks; Stage 2: exact float32 rerank
-- with full live/non-Secret/chunk-member/ItemFilter eligibility in SQL).
-- Triggers purge affected binary rows and blocks atomically on chunk deletion, re-embed,
-- or Secret promotion so no retired or Secret vector signature can survive.

CREATE TABLE IF NOT EXISTS chunk_vec_bin (
  chunk_rowid   INTEGER PRIMARY KEY,
  index_version TEXT NOT NULL,
  dim           INTEGER NOT NULL,
  bin           BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS chunk_vec_blocks (
  block_id      INTEGER PRIMARY KEY,
  index_version TEXT NOT NULL,
  dim           INTEGER NOT NULL,
  rowids        BLOB NOT NULL,
  bins          BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunk_vec_blocks_ver ON chunk_vec_blocks(index_version, block_id);

CREATE TRIGGER IF NOT EXISTS trg_chunks_vec_bin_ad AFTER DELETE ON chunks BEGIN
  DELETE FROM chunk_vec_bin WHERE chunk_rowid = old.rowid;
  DELETE FROM chunk_vec_blocks WHERE block_id = (old.rowid >> 8);
END;

CREATE TRIGGER IF NOT EXISTS trg_chunks_vec_bin_au AFTER UPDATE OF embedding, index_version ON chunks BEGIN
  DELETE FROM chunk_vec_bin WHERE chunk_rowid = old.rowid;
  DELETE FROM chunk_vec_blocks WHERE block_id = (old.rowid >> 8);
END;
