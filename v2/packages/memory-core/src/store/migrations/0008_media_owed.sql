-- 0008: Media-cache disk-removal debt table, chunk triggers, and parent-chain indexes (L0 Amendment 32).
-- Does not alter any existing column of 0001_initial.sql.

CREATE TABLE media_owed (
  sha256     TEXT PRIMARY KEY,
  owed_since INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER trg_chunks_media_owed_ad AFTER DELETE ON chunks
WHEN old.media_sha256 IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM chunks WHERE media_sha256 = old.media_sha256) BEGIN
  INSERT INTO media_owed(sha256, owed_since)
  VALUES (
    old.media_sha256,
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  )
  ON CONFLICT(sha256) DO NOTHING;
END;

CREATE TRIGGER trg_chunks_media_owed_au AFTER UPDATE OF media_sha256 ON chunks
WHEN old.media_sha256 IS NOT NULL
  AND old.media_sha256 IS NOT new.media_sha256
  AND NOT EXISTS (SELECT 1 FROM chunks WHERE media_sha256 = old.media_sha256) BEGIN
  INSERT INTO media_owed(sha256, owed_since)
  VALUES (
    old.media_sha256,
    CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)
  )
  ON CONFLICT(sha256) DO NOTHING;
END;

CREATE TRIGGER trg_chunks_media_cancel_ai AFTER INSERT ON chunks
WHEN new.media_sha256 IS NOT NULL BEGIN
  DELETE FROM media_owed WHERE sha256 = new.media_sha256;
END;

CREATE TRIGGER trg_chunks_media_cancel_au AFTER UPDATE OF media_sha256 ON chunks
WHEN new.media_sha256 IS NOT NULL BEGIN
  DELETE FROM media_owed WHERE sha256 = new.media_sha256;
END;

CREATE INDEX IF NOT EXISTS idx_conversations_parent
  ON conversations(parent_conversation_id)
  WHERE parent_conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_folders_parent
  ON folders(parent_folder_id)
  WHERE parent_folder_id IS NOT NULL;
