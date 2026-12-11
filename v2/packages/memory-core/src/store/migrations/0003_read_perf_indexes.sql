-- Composite partial indexes for source- and account-filtered item lists so
-- ORDER BY COALESCE(authored_at, saved_at) DESC / saved_at DESC never builds
-- a temp B-tree over hundreds of thousands of rows.
CREATE INDEX IF NOT EXISTS idx_items_source_authored
  ON items(source, COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30;

CREATE INDEX IF NOT EXISTS idx_items_source_saved
  ON items(source, saved_at DESC, id DESC)
  WHERE status = 'live' AND tier != 30;

CREATE INDEX IF NOT EXISTS idx_items_account_authored
  ON items(account_id, COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30;

CREATE INDEX IF NOT EXISTS idx_items_conv_rowid
  ON items(conversation_id)
  WHERE status = 'live' AND tier != 30;
