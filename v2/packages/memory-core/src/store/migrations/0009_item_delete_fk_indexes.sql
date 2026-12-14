-- Non-partial foreign-key indexes for columns referencing items(id).
-- SQLite does not use partial indexes (WHERE col IS NOT NULL) when enforcing
-- ON DELETE CASCADE / ON DELETE SET NULL, which previously caused full table
-- scans of items, chunks, edges, and work_owed for every deleted item row.

CREATE INDEX IF NOT EXISTS idx_items_parent_fk ON items(parent_item_id);
CREATE INDEX IF NOT EXISTS idx_items_superseded_fk ON items(superseded_by);
CREATE INDEX IF NOT EXISTS idx_chunks_last_item_fk ON chunks(last_item_id);
CREATE INDEX IF NOT EXISTS idx_edges_dst_fk ON edges(dst_id);
CREATE INDEX IF NOT EXISTS idx_work_owed_item_fk ON work_owed(item_id);
