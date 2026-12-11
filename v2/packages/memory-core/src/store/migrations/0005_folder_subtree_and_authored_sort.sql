-- Fast B-tree range seek for slash-delimited folder subtree queries
-- (supports both explicit folders.path and path-in-name migrated folders).
CREATE INDEX IF NOT EXISTS idx_folders_account_lpath
  ON folders(account_id, LOWER(COALESCE(NULLIF(path, ''), name)));

-- Composite partial indexes for dated-first newest_authored / oldest_authored sorts
-- so undated items (authored_at IS NULL, e.g. directory stubs) never outrank dated
-- items and unfiltered source/account listings stay index-driven.
CREATE INDEX IF NOT EXISTS idx_items_source_authored_dated
  ON items(source, (authored_at IS NULL) ASC, COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30;

CREATE INDEX IF NOT EXISTS idx_items_account_authored_dated
  ON items(account_id, (authored_at IS NULL) ASC, COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30;
