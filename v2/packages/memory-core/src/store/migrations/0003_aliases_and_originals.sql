-- 0003: Conversation aliases and item originals with disk-removal debt (L0 Amendment 18).
-- Does not alter any existing column of 0001_initial.sql.

-- 1. Conversation alias map (Amendment 18, commit 1)
CREATE TABLE conversation_aliases (
  account_id      TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id     TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  PRIMARY KEY (account_id, external_id)
) WITHOUT ROWID;

CREATE INDEX idx_conversation_aliases_conv ON conversation_aliases(conversation_id);

-- 2. Item original column and disk-removal debt table (Amendment 18, commit 2)
ALTER TABLE items ADD COLUMN original TEXT;

CREATE TABLE originals_owed (
  account_id TEXT NOT NULL,
  item_id    TEXT NOT NULL,
  owed_since INTEGER NOT NULL,
  PRIMARY KEY (account_id, item_id)
) WITHOUT ROWID;

-- Database-written debt whenever a local original is cleared or an item row is deleted.
CREATE TRIGGER trg_items_orig_owed_au AFTER UPDATE OF original ON items
WHEN json_extract(old.original, '$.kind') = 'local'
  AND (new.original IS NULL OR json_extract(new.original, '$.kind') != 'local') BEGIN
  INSERT INTO originals_owed(account_id, item_id, owed_since)
  VALUES (
    old.account_id,
    old.id,
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  )
  ON CONFLICT(account_id, item_id) DO NOTHING;
END;

CREATE TRIGGER trg_items_orig_owed_ad AFTER DELETE ON items
WHEN json_extract(old.original, '$.kind') = 'local' BEGIN
  INSERT INTO originals_owed(account_id, item_id, owed_since)
  VALUES (
    old.account_id,
    old.id,
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  )
  ON CONFLICT(account_id, item_id) DO NOTHING;
END;

-- Giving an item a local original cancels any owed removal for that item in the same transaction.
CREATE TRIGGER trg_items_orig_cancel_ai AFTER INSERT ON items
WHEN json_extract(new.original, '$.kind') = 'local' BEGIN
  DELETE FROM originals_owed WHERE account_id = new.account_id AND item_id = new.id;
END;

CREATE TRIGGER trg_items_orig_cancel_au AFTER UPDATE OF original ON items
WHEN json_extract(new.original, '$.kind') = 'local' BEGIN
  DELETE FROM originals_owed WHERE account_id = new.account_id AND item_id = new.id;
END;
