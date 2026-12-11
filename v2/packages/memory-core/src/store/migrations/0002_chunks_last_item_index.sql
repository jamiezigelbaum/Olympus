-- Partial index on chunks(last_item_id) so deleteChunksForItem and item deletes
-- use MULTI-INDEX OR seeks instead of scanning the full chunks table.
CREATE INDEX IF NOT EXISTS idx_chunks_last_item_id
  ON chunks(last_item_id)
  WHERE last_item_id IS NOT NULL;
