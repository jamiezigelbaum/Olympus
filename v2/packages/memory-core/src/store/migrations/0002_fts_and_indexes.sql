-- 0002: FTS5 tables (with secure-delete), trigram name search, explicit chunk_members,
-- chunk effective-level view over chunk_members, parent-child / judge-verdict / embed-state
-- helper tables, derived queue partial indexes, and backfill (Plan 3.1, 3.2, Amendment 9).
-- Does not alter any column of 0001_initial.sql.

-- 1. Full-text search over chunks (unicode61 with Latin diacritic folding, 2/3-char prefixes, secure-delete for P10)
CREATE VIRTUAL TABLE chunks_fts USING fts5(
  text,
  heading,
  content='chunks',
  content_rowid='rowid',
  tokenize='unicode61 remove_diacritics 2',
  prefix='2 3'
);
INSERT INTO chunks_fts(chunks_fts, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER trg_chunks_fts_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, text, heading)
  VALUES (new.rowid, new.text, COALESCE(new.heading, ''));
END;

CREATE TRIGGER trg_chunks_fts_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text, heading)
  VALUES ('delete', old.rowid, old.text, COALESCE(old.heading, ''));
END;

CREATE TRIGGER trg_chunks_fts_au AFTER UPDATE OF text, heading ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, text, heading)
  VALUES ('delete', old.rowid, old.text, COALESCE(old.heading, ''));
  INSERT INTO chunks_fts(rowid, text, heading)
  VALUES (new.rowid, new.text, COALESCE(new.heading, ''));
END;

-- 2. Trigram search over people, identities, conversation titles, folder names, and item titles
CREATE TABLE names_fts_entries (
  rowid       INTEGER PRIMARY KEY,
  entity_kind TEXT NOT NULL CHECK (entity_kind IN ('person','identity','conversation','folder','item')),
  entity_id   TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  name        TEXT NOT NULL,
  source      TEXT NOT NULL DEFAULT '',
  detail      TEXT,
  UNIQUE (entity_kind, entity_id)
);

CREATE VIRTUAL TABLE names_trigram_fts USING fts5(
  name,
  content='names_fts_entries',
  content_rowid='rowid',
  tokenize='trigram'
);
INSERT INTO names_trigram_fts(names_trigram_fts, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER trg_names_fts_ai AFTER INSERT ON names_fts_entries BEGIN
  INSERT INTO names_trigram_fts(rowid, name) VALUES (new.rowid, new.name);
END;

CREATE TRIGGER trg_names_fts_ad AFTER DELETE ON names_fts_entries BEGIN
  INSERT INTO names_trigram_fts(names_trigram_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
END;

CREATE TRIGGER trg_names_fts_au AFTER UPDATE OF name ON names_fts_entries BEGIN
  INSERT INTO names_trigram_fts(names_trigram_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
  INSERT INTO names_trigram_fts(rowid, name) VALUES (new.rowid, new.name);
END;

CREATE TRIGGER trg_people_names_ai AFTER INSERT ON people
WHEN new.display_name IS NOT NULL AND new.display_name != '' BEGIN
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  VALUES ('person', new.id, new.id, new.display_name, '', NULL);
END;

CREATE TRIGGER trg_people_names_au AFTER UPDATE OF display_name ON people
WHEN old.display_name IS NOT new.display_name BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'person' AND entity_id = old.id;
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  SELECT 'person', new.id, new.id, new.display_name, '', NULL
  WHERE new.display_name IS NOT NULL AND new.display_name != '';
END;

CREATE TRIGGER trg_people_names_ad AFTER DELETE ON people BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'person' AND entity_id = old.id;
END;

CREATE TRIGGER trg_identities_names_ai AFTER INSERT ON identities
WHEN new.display_name IS NOT NULL AND new.display_name != '' BEGIN
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  VALUES ('identity', new.id, new.person_id, new.display_name, new.source, new.value_norm);
END;

CREATE TRIGGER trg_identities_names_au AFTER UPDATE OF display_name, person_id, value_norm ON identities
WHEN old.display_name IS NOT new.display_name OR old.person_id != new.person_id OR old.value_norm != new.value_norm BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'identity' AND entity_id = old.id;
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  SELECT 'identity', new.id, new.person_id, new.display_name, new.source, new.value_norm
  WHERE new.display_name IS NOT NULL AND new.display_name != '';
END;

CREATE TRIGGER trg_identities_names_ad AFTER DELETE ON identities BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'identity' AND entity_id = old.id;
END;

CREATE TRIGGER trg_conversations_names_ai AFTER INSERT ON conversations
WHEN new.title IS NOT NULL AND new.title != '' BEGIN
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  VALUES (
    'conversation', new.id, new.id, new.title,
    COALESCE((SELECT source FROM accounts WHERE id = new.account_id), ''), new.kind
  );
END;

CREATE TRIGGER trg_conversations_names_au AFTER UPDATE OF title, kind ON conversations
WHEN old.title IS NOT new.title OR old.kind != new.kind BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'conversation' AND entity_id = old.id;
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  SELECT 'conversation', new.id, new.id, new.title,
         COALESCE((SELECT source FROM accounts WHERE id = new.account_id), ''), new.kind
  WHERE new.title IS NOT NULL AND new.title != '';
END;

CREATE TRIGGER trg_conversations_names_ad AFTER DELETE ON conversations BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'conversation' AND entity_id = old.id;
END;

CREATE TRIGGER trg_folders_names_ai AFTER INSERT ON folders
WHEN new.name IS NOT NULL AND new.name != '' BEGIN
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  VALUES (
    'folder', new.id, new.id, new.name,
    COALESCE((SELECT source FROM accounts WHERE id = new.account_id), ''),
    COALESCE(new.path, new.grouping_kind)
  );
END;

CREATE TRIGGER trg_folders_names_au AFTER UPDATE OF name, path, grouping_kind ON folders
WHEN old.name IS NOT new.name OR old.path IS NOT new.path OR old.grouping_kind != new.grouping_kind BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'folder' AND entity_id = old.id;
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  SELECT 'folder', new.id, new.id, new.name,
         COALESCE((SELECT source FROM accounts WHERE id = new.account_id), ''),
         COALESCE(new.path, new.grouping_kind)
  WHERE new.name IS NOT NULL AND new.name != '';
END;

CREATE TRIGGER trg_folders_names_ad AFTER DELETE ON folders BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'folder' AND entity_id = old.id;
END;

-- Item titles are indexed only while live and non-Secret; 0<->10 tier changes skip this trigger.
CREATE TRIGGER trg_items_names_ai AFTER INSERT ON items
WHEN new.status = 'live' AND new.tier != 30 AND new.title IS NOT NULL AND new.title != '' BEGIN
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  VALUES ('item', new.id, new.id, new.title, new.source, new.media_kind);
END;

CREATE TRIGGER trg_items_names_au AFTER UPDATE OF title, status, tier ON items
WHEN old.title IS NOT new.title OR old.status != new.status OR (old.tier = 30) != (new.tier = 30) BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'item' AND entity_id = old.id;
  INSERT INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
  SELECT 'item', new.id, new.id, new.title, new.source, new.media_kind
  WHERE new.status = 'live' AND new.tier != 30 AND new.title IS NOT NULL AND new.title != '';
END;

CREATE TRIGGER trg_items_names_ad AFTER DELETE ON items BEGIN
  DELETE FROM names_fts_entries WHERE entity_kind = 'item' AND entity_id = old.id;
END;

-- 3. Explicit chunk membership and single effective-level relation (Wall 1, Amendment 9)
-- A chunk's level is always the highest level among its named members; never computed from dates.
CREATE TABLE chunk_members (
  chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  item_id  TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (chunk_id, item_id)
) WITHOUT ROWID;

CREATE INDEX idx_chunk_members_item ON chunk_members(item_id, chunk_id);

CREATE VIEW chunk_effective_levels AS
SELECT
  c.rowid AS chunk_rowid,
  c.id AS chunk_id,
  c.item_id,
  CASE
    WHEN EXISTS (SELECT 1 FROM chunk_members cm WHERE cm.chunk_id = c.id)
      AND NOT EXISTS (
        SELECT 1
        FROM chunk_members cm
        JOIN items m ON m.id = cm.item_id
        WHERE cm.chunk_id = c.id AND m.status != 'live'
      )
    THEN 1
    ELSE 0
  END AS is_live,
  COALESCE((
    SELECT MAX(m.tier)
    FROM chunk_members cm
    JOIN items m ON m.id = cm.item_id
    WHERE cm.chunk_id = c.id
  ), 30) AS effective_tier
FROM chunks c;

-- 4. Helper tables for parent-child following (Amendment 5) and judged-verdict recall on rule removal
CREATE TABLE child_inheritance (
  item_id         TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  follows_conv    INTEGER NOT NULL DEFAULT 0,
  follows_folders INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE item_judge_verdicts (
  item_id       TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  judged_hash   TEXT NOT NULL,
  level         INTEGER NOT NULL CHECK (level IN (0, 10)),
  judge_version TEXT NOT NULL,
  tier_model    TEXT NOT NULL,
  judged_at     INTEGER NOT NULL
) WITHOUT ROWID;

-- 5. Derived queue partial indexes and O(1) idle embed-state index (Plan 3.2, Fix 3)
CREATE INDEX idx_q_extract
  ON items(COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND extract_status = 'pending';

CREATE INDEX idx_q_screen
  ON items(COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND extract_status = 'ready' AND body_hash IS NOT NULL
    AND (screened_hash IS NULL OR screened_hash != body_hash);

CREATE INDEX idx_q_judge
  ON items(COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND extract_status = 'ready' AND screened_hash = body_hash
    AND tier != 30 AND tier_source = 'pending';

CREATE INDEX idx_chunks_media_sha256 ON chunks(media_sha256) WHERE media_sha256 IS NOT NULL;

-- Tracks each eligible item's embedded index_version(s), or '' when it has no embedded chunk.
-- Querying index_version < active OR index_version > active is O(1) with zero SCAN when idle.
CREATE TABLE item_embed_state (
  index_version TEXT NOT NULL,
  item_id       TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (index_version, item_id)
) WITHOUT ROWID;

CREATE INDEX idx_item_embed_state_item ON item_embed_state(item_id, index_version);

CREATE TRIGGER trg_items_embed_ai AFTER INSERT ON items
WHEN new.status = 'live' AND new.extract_status = 'ready' AND new.body_hash IS NOT NULL
  AND new.screened_hash = new.body_hash AND new.tier != 30 BEGIN
  INSERT OR IGNORE INTO item_embed_state(index_version, item_id) VALUES ('', new.id);
END;

CREATE TRIGGER trg_items_embed_au AFTER UPDATE OF status, extract_status, body_hash, screened_hash, tier ON items
WHEN old.status != new.status OR old.extract_status != new.extract_status
  OR old.body_hash IS NOT new.body_hash OR old.screened_hash IS NOT new.screened_hash
  OR (old.tier = 30) != (new.tier = 30) BEGIN
  DELETE FROM item_embed_state WHERE item_id = new.id;
  INSERT OR IGNORE INTO item_embed_state(index_version, item_id)
  SELECT DISTINCT c.index_version, new.id
  FROM chunk_members cm
  JOIN chunks c ON c.id = cm.chunk_id
  WHERE cm.item_id = new.id
    AND c.embedding IS NOT NULL
    AND new.status = 'live' AND new.extract_status = 'ready'
    AND new.body_hash IS NOT NULL AND new.screened_hash = new.body_hash AND new.tier != 30;
  INSERT OR IGNORE INTO item_embed_state(index_version, item_id)
  SELECT '', new.id
  WHERE new.status = 'live' AND new.extract_status = 'ready'
    AND new.body_hash IS NOT NULL AND new.screened_hash = new.body_hash AND new.tier != 30
    AND NOT EXISTS (
      SELECT 1 FROM chunk_members cm
      JOIN chunks c ON c.id = cm.chunk_id
      WHERE cm.item_id = new.id AND c.embedding IS NOT NULL
    );
END;

CREATE TRIGGER trg_cm_embed_ai AFTER INSERT ON chunk_members BEGIN
  DELETE FROM item_embed_state
  WHERE item_id = new.item_id
    AND index_version = ''
    AND EXISTS (SELECT 1 FROM chunks c WHERE c.id = new.chunk_id AND c.embedding IS NOT NULL);
  INSERT OR IGNORE INTO item_embed_state(index_version, item_id)
  SELECT c.index_version, new.item_id
  FROM chunks c
  JOIN items i ON i.id = new.item_id
  WHERE c.id = new.chunk_id
    AND c.embedding IS NOT NULL
    AND i.status = 'live' AND i.extract_status = 'ready'
    AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash AND i.tier != 30;
END;

CREATE TRIGGER trg_chunks_embed_bd BEFORE DELETE ON chunks
WHEN old.embedding IS NOT NULL BEGIN
  DELETE FROM item_embed_state
  WHERE index_version = old.index_version
    AND item_id IN (SELECT item_id FROM chunk_members WHERE chunk_id = old.id)
    AND NOT EXISTS (
      SELECT 1 FROM chunk_members cm2
      JOIN chunks c2 ON c2.id = cm2.chunk_id
      WHERE cm2.item_id = item_embed_state.item_id
        AND c2.id != old.id
        AND c2.embedding IS NOT NULL
        AND c2.index_version = old.index_version
    );
  INSERT OR IGNORE INTO item_embed_state(index_version, item_id)
  SELECT '', i.id
  FROM chunk_members cm
  JOIN items i ON i.id = cm.item_id
  WHERE cm.chunk_id = old.id
    AND i.status = 'live' AND i.extract_status = 'ready'
    AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash AND i.tier != 30
    AND NOT EXISTS (
      SELECT 1 FROM chunk_members cm2
      JOIN chunks c2 ON c2.id = cm2.chunk_id
      WHERE cm2.item_id = i.id
        AND c2.id != old.id
        AND c2.embedding IS NOT NULL
    );
END;

-- 6. Read, paging, parent-child, rule-raise, and ledger indexes
CREATE INDEX idx_items_live_saved ON items(saved_at DESC, id DESC) WHERE status = 'live' AND tier != 30;
CREATE INDEX idx_items_live_authored ON items(COALESCE(authored_at, saved_at) DESC, id DESC) WHERE status = 'live' AND tier != 30;
CREATE INDEX idx_items_conv_time ON items(conversation_id, COALESCE(authored_at, saved_at) DESC, id DESC) WHERE status = 'live' AND tier != 30;
CREATE INDEX idx_items_parent ON items(parent_item_id) WHERE parent_item_id IS NOT NULL;
CREATE INDEX idx_items_account ON items(account_id) WHERE status = 'live';
CREATE INDEX idx_items_source ON items(source) WHERE status = 'live';
CREATE INDEX idx_items_sender ON items(sender_identity_id) WHERE status = 'live' AND tier != 30;
CREATE INDEX idx_item_folders_folder ON item_folders(folder_id, item_id);
CREATE INDEX idx_item_people_person ON item_people(person_id, item_id);
CREATE INDEX idx_chunks_item_id ON chunks(item_id, chunk_index);
CREATE INDEX idx_edges_dst ON edges(dst_id) WHERE dst_id IS NOT NULL;
CREATE INDEX idx_edges_unresolved ON edges(account_id, dst_external_id) WHERE dst_id IS NULL;
CREATE INDEX idx_identities_person ON identities(person_id);
CREATE INDEX idx_conversations_account ON conversations(account_id, last_item_at DESC);
CREATE INDEX idx_conversations_parent ON conversations(parent_conversation_id) WHERE parent_conversation_id IS NOT NULL;
CREATE INDEX idx_folders_account ON folders(account_id, name);
CREATE INDEX idx_folders_parent ON folders(parent_folder_id) WHERE parent_folder_id IS NOT NULL;
CREATE INDEX idx_spending_bucket_day ON spending(bucket, day_utc);
CREATE INDEX idx_changes_undoable ON changes(created_at DESC) WHERE undone_at IS NULL;

-- 7. Backfill any rows already present in 0001 tables before 0002 ran
INSERT INTO chunks_fts(rowid, text, heading)
SELECT rowid, text, COALESCE(heading, '') FROM chunks;

INSERT OR IGNORE INTO chunk_members(chunk_id, item_id)
SELECT id, item_id FROM chunks;

INSERT OR IGNORE INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
SELECT 'person', id, id, display_name, '', NULL FROM people
WHERE display_name IS NOT NULL AND display_name != '';

INSERT OR IGNORE INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
SELECT 'identity', id, person_id, display_name, source, value_norm FROM identities
WHERE display_name IS NOT NULL AND display_name != '';

INSERT OR IGNORE INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
SELECT 'conversation', c.id, c.id, c.title, COALESCE(a.source, ''), c.kind
FROM conversations c LEFT JOIN accounts a ON a.id = c.account_id
WHERE c.title IS NOT NULL AND c.title != '';

INSERT OR IGNORE INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
SELECT 'folder', f.id, f.id, f.name, COALESCE(a.source, ''), COALESCE(f.path, f.grouping_kind)
FROM folders f LEFT JOIN accounts a ON a.id = f.account_id
WHERE f.name IS NOT NULL AND f.name != '';

INSERT OR IGNORE INTO names_fts_entries(entity_kind, entity_id, target_id, name, source, detail)
SELECT 'item', id, id, title, source, media_kind FROM items
WHERE status = 'live' AND tier != 30 AND title IS NOT NULL AND title != '';

INSERT OR IGNORE INTO item_embed_state(index_version, item_id)
SELECT DISTINCT c.index_version, cm.item_id
FROM chunk_members cm
JOIN chunks c ON c.id = cm.chunk_id
JOIN items i ON i.id = cm.item_id
WHERE c.embedding IS NOT NULL
  AND i.status = 'live' AND i.extract_status = 'ready'
  AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash AND i.tier != 30;

INSERT OR IGNORE INTO item_embed_state(index_version, item_id)
SELECT '', i.id FROM items i
WHERE i.status = 'live' AND i.extract_status = 'ready'
  AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash AND i.tier != 30
  AND NOT EXISTS (
    SELECT 1 FROM chunk_members cm
    JOIN chunks c ON c.id = cm.chunk_id
    WHERE cm.item_id = i.id AND c.embedding IS NOT NULL
  );

INSERT OR IGNORE INTO item_judge_verdicts(item_id, judged_hash, level, judge_version, tier_model, judged_at)
SELECT id, judged_hash, tier, COALESCE(judge_version, ''), COALESCE(tier_model, ''), COALESCE(judged_at, updated_at)
FROM items
WHERE tier_source = 'judge' AND judged_hash IS NOT NULL AND tier IN (0, 10);
