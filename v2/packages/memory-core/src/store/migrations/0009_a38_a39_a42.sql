-- 0009: Folder membership stamps (A38), person name winner index (A39), and journal debt at all three item ends (A42).
-- Does not alter any existing column of 0001_initial.sql.
-- Note: `migrate.ts` replaces `__NAME_SOURCE_RANK_SQL__` from `IDENTITY_NAME_SOURCE_ORDER` in `types.ts`.

-- 1. Per-pair folder listing stamp for `applyFolderMembers` (L0 Amendment 38)
ALTER TABLE item_folders ADD COLUMN listing TEXT;
CREATE INDEX idx_item_folders_folder_listing ON item_folders(folder_id, listing);

-- 2. Partial expression index for one-row person display_name resolution (L0 Amendment 39)
CREATE INDEX idx_identities_person_best_name
  ON identities(person_id, (__NAME_SOURCE_RANK_SQL__) DESC, created_at ASC)
  WHERE display_name IS NOT NULL AND TRIM(display_name) != '';

-- 3. Journal debt recorded by the database at all three ends of an item's text (L0 Amendment 42)
DROP TRIGGER IF EXISTS trg_items_secret_journal_au;

CREATE TRIGGER trg_items_end_journal_au AFTER UPDATE OF tier, status ON items
WHEN (old.tier != 30 AND new.tier = 30)
  OR (old.status != 'deleted' AND new.status = 'deleted') BEGIN
  UPDATE journal_state
  SET clear_owed_since = COALESCE(
    clear_owed_since,
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  )
  WHERE id = 1;
END;

CREATE TRIGGER trg_items_end_journal_ad AFTER DELETE ON items BEGIN
  UPDATE journal_state
  SET clear_owed_since = COALESCE(
    clear_owed_since,
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  )
  WHERE id = 1;
END;
