-- Olympus 2.0 unified SQLite schema (collapsed from migrations 0001..0009).
-- `migrate.ts` substitutes `__STRONG_IDENTITY_KINDS__` and `__NAME_SOURCE_RANK_SQL__`.

CREATE TABLE schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  INTEGER NOT NULL
);

-- 1. Connected source accounts
CREATE TABLE accounts (
  id                   TEXT PRIMARY KEY,
  source               TEXT NOT NULL,
  part                 TEXT NOT NULL DEFAULT 'default',
  external_account_id  TEXT NOT NULL,
  display_name         TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active','paused','auth_error','rate_limited','needs_owner','stale','error')),
  cursor_json          TEXT NOT NULL DEFAULT '{}',
  config_json          TEXT NOT NULL DEFAULT '{}',
  last_success_at      INTEGER,
  last_attempt_at      INTEGER,
  next_attempt_at      INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL,
  UNIQUE (source, part, external_account_id)
);

-- 2. Conversations and aliases
CREATE TABLE conversations (
  id                     TEXT PRIMARY KEY,
  account_id             TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id            TEXT NOT NULL,
  parent_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  kind                   TEXT NOT NULL,
  title                  TEXT NOT NULL,
  last_item_at           INTEGER,
  metadata_json          TEXT NOT NULL DEFAULT '{}',
  UNIQUE (account_id, external_id)
);

CREATE TABLE conversation_aliases (
  account_id      TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id     TEXT NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  PRIMARY KEY (account_id, external_id)
) WITHOUT ROWID;

-- 3. Groupings: folders, labels, tags, notebooks
CREATE TABLE folders (
  id               TEXT PRIMARY KEY,
  account_id       TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id      TEXT NOT NULL,
  grouping_kind    TEXT NOT NULL DEFAULT 'folder',
  name             TEXT NOT NULL,
  parent_folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  path             TEXT,
  sync_mode        TEXT CHECK (sync_mode IN ('full','names_only','skip')),
  metadata_json    TEXT NOT NULL DEFAULT '{}',
  UNIQUE (account_id, grouping_kind, external_id)
);

-- 4. People, identities (strong vs weak keys), and exclusions
CREATE TABLE people (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_owner     INTEGER NOT NULL DEFAULT 0,
  is_exchanged INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE identities (
  id           TEXT PRIMARY KEY,
  person_id    TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL,
  value_norm   TEXT NOT NULL,
  display_name TEXT,
  name_source  TEXT NOT NULL DEFAULT 'raw' CHECK (name_source IN ('contact','profile','raw')),
  is_shared    INTEGER NOT NULL DEFAULT 0,
  link_reason  TEXT NOT NULL,
  source       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE people_exclusions (
  person_a_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  person_b_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (person_a_id, person_b_id),
  CHECK (person_a_id < person_b_id)
);

-- 5. Authoritative items table and item relations
CREATE TABLE items (
  id                 TEXT PRIMARY KEY,
  account_id         TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  source             TEXT NOT NULL,
  part               TEXT NOT NULL DEFAULT 'default',
  external_id        TEXT NOT NULL,
  parent_item_id     TEXT REFERENCES items(id) ON DELETE CASCADE,
  conversation_id    TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  media_kind         TEXT NOT NULL,
  message_kind       TEXT NOT NULL DEFAULT 'message',
  title              TEXT,
  sender_identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL,
  is_from_me         INTEGER NOT NULL DEFAULT 0,
  forwarded_from     TEXT,
  quoted_author      TEXT,
  canonical_url      TEXT,
  body_text          TEXT,
  body_hash          TEXT,
  authored_at        INTEGER,
  saved_at           INTEGER NOT NULL,
  saved_at_estimated INTEGER NOT NULL DEFAULT 0,
  updated_at         INTEGER NOT NULL,
  status             TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','superseded','deleted')),
  superseded_by      TEXT REFERENCES items(id) ON DELETE SET NULL,
  deleted_at         INTEGER,
  tier               INTEGER NOT NULL DEFAULT 10 CHECK (tier IN (0, 10, 20, 30)),
  tier_source        TEXT NOT NULL DEFAULT 'pending'
                     CHECK (tier_source IN ('pending','owner_rule','judge','manual','secret_screen')),
  tier_model         TEXT,
  judge_version      TEXT,
  judged_hash        TEXT,
  judged_at          INTEGER,
  screened_hash      TEXT,
  extract_status     TEXT NOT NULL DEFAULT 'pending'
                     CHECK (extract_status IN ('pending','ready','failed','skipped')),
  extract_partial    INTEGER NOT NULL DEFAULT 0,
  extract_model      TEXT,
  extract_error      TEXT,
  metadata_json      TEXT NOT NULL DEFAULT '{}',
  original           TEXT,
  body_chars         INTEGER NOT NULL DEFAULT 0,
  UNIQUE (account_id, external_id)
);

CREATE TABLE item_folders (
  item_id   TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  added_at  INTEGER NOT NULL,
  listing   TEXT,
  PRIMARY KEY (item_id, folder_id)
);

CREATE TABLE item_people (
  item_id    TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  person_id  TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('sender','recipient','participant','owner_tagged')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, person_id, role)
);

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

-- 6. Derived chunks, explicit chunk membership, and effective-level view
CREATE TABLE chunks (
  id              TEXT PRIMARY KEY,
  item_id         TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  last_item_id    TEXT REFERENCES items(id) ON DELETE CASCADE,
  chunk_index     INTEGER NOT NULL,
  start_char      INTEGER NOT NULL DEFAULT 0,
  end_char        INTEGER NOT NULL DEFAULT 0,
  heading         TEXT,
  text            TEXT NOT NULL,
  text_hash       TEXT NOT NULL,
  media_path      TEXT,
  media_sha256    TEXT,
  embedding       BLOB,
  embedding_model TEXT,
  embedding_dim   INTEGER,
  index_version   TEXT NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_chunks_identity ON chunks(item_id, COALESCE(last_item_id, ''), chunk_index);

CREATE TABLE chunk_members (
  chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  item_id  TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  PRIMARY KEY (chunk_id, item_id)
) WITHOUT ROWID;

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
  ), 30) AS effective_tier,
  COALESCE((
    SELECT json_group_array(json_object('id', m.id, 'conversation_id', m.conversation_id))
    FROM chunk_members cm
    JOIN items m ON m.id = cm.item_id
    WHERE cm.chunk_id = c.id AND m.tier > 0
  ), '[]') AS protected_members_json
FROM chunks c;

-- 7. Deterministic reply edges, owner rules, failures, undo changes, and spending
CREATE TABLE edges (
  src_id          TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  account_id      TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  dst_external_id TEXT NOT NULL,
  dst_id          TEXT REFERENCES items(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL DEFAULT 'replies_to' CHECK (kind IN ('replies_to')),
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (src_id, dst_external_id, kind)
);

CREATE TABLE owner_rules (
  id            TEXT PRIMARY KEY,
  target_kind   TEXT NOT NULL CHECK (target_kind IN ('source','account','folder','conversation','label','tag','notebook','person','item')),
  target_id     TEXT NOT NULL,
  rule_kind     TEXT NOT NULL CHECK (rule_kind IN ('tier','person_about','person_correction')),
  tier          INTEGER CHECK (tier IN (0, 10, 20, 30)),
  value_json    TEXT NOT NULL DEFAULT '{}',
  source_origin TEXT NOT NULL CHECK (source_origin IN ('dashboard','agent','migrator')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (target_kind, target_id, rule_kind)
);

CREATE TABLE work_failures (
  item_id         TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  stage           TEXT NOT NULL CHECK (stage IN ('extract','screen','judge','embed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT NOT NULL,
  parked          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, stage)
);

CREATE TABLE changes (
  id          TEXT PRIMARY KEY,
  actor       TEXT NOT NULL,
  op          TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json  TEXT NOT NULL,
  undone_at   INTEGER,
  created_at  INTEGER NOT NULL
);

CREATE TABLE spending (
  id               TEXT PRIMARY KEY,
  bucket           TEXT NOT NULL,
  job              TEXT,
  model_short_name TEXT,
  day_utc          TEXT NOT NULL,
  cost_microusd    INTEGER NOT NULL,
  units            INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
);

-- 8. Full-text search (secure-delete enabled) and trigram name search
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

-- 9. Derived work-owed queue, embed re-chunk debt, and active index version
CREATE TABLE embed_active_version (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  index_version TEXT
);
INSERT OR IGNORE INTO embed_active_version(id, index_version) VALUES (1, NULL);

CREATE TABLE work_owed (
  stage    TEXT NOT NULL CHECK (stage IN ('extract','screen','judge','embed')),
  item_id  TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  sort_ts  INTEGER NOT NULL,
  ready_at INTEGER NOT NULL DEFAULT 0,
  parked   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (stage, item_id)
) WITHOUT ROWID;

CREATE TABLE embed_rechunk_owed (
  item_id  TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  sort_ts  INTEGER NOT NULL,
  ready_at INTEGER NOT NULL DEFAULT 0,
  parked   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TRIGGER trg_wf_owed_ai AFTER INSERT ON work_failures BEGIN
  UPDATE work_owed SET ready_at = new.next_attempt_at, parked = new.parked
  WHERE stage = new.stage AND item_id = new.item_id;
  UPDATE embed_rechunk_owed SET ready_at = new.next_attempt_at, parked = new.parked
  WHERE new.stage = 'embed' AND item_id = new.item_id;
END;

CREATE TRIGGER trg_wf_owed_au AFTER UPDATE OF next_attempt_at, parked ON work_failures BEGIN
  UPDATE work_owed SET ready_at = new.next_attempt_at, parked = new.parked
  WHERE stage = new.stage AND item_id = new.item_id;
  UPDATE embed_rechunk_owed SET ready_at = new.next_attempt_at, parked = new.parked
  WHERE new.stage = 'embed' AND item_id = new.item_id;
END;

CREATE TRIGGER trg_wf_owed_ad AFTER DELETE ON work_failures BEGIN
  UPDATE work_owed SET ready_at = 0, parked = 0
  WHERE stage = old.stage AND item_id = old.item_id;
  UPDATE embed_rechunk_owed SET ready_at = 0, parked = 0
  WHERE old.stage = 'embed' AND item_id = old.item_id;
END;

CREATE TRIGGER trg_items_owed_ai AFTER INSERT ON items
WHEN new.status = 'live' AND new.tier != 30 BEGIN
  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'extract', new.id, COALESCE(new.authored_at, new.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'extract'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'extract'), 0)
  WHERE new.extract_status = 'pending'
  ON CONFLICT(stage, item_id) DO NOTHING;

  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'screen', new.id, COALESCE(new.authored_at, new.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'screen'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'screen'), 0)
  WHERE new.extract_status = 'ready' AND new.body_hash IS NOT NULL
    AND (new.screened_hash IS NULL OR new.screened_hash != new.body_hash)
  ON CONFLICT(stage, item_id) DO NOTHING;

  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'judge', new.id, COALESCE(new.authored_at, new.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'judge'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'judge'), 0)
  WHERE new.extract_status = 'ready' AND new.body_hash IS NOT NULL
    AND new.screened_hash = new.body_hash AND new.tier_source = 'pending'
  ON CONFLICT(stage, item_id) DO NOTHING;

  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'embed', new.id, COALESCE(new.authored_at, new.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'embed'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'embed'), 0)
  FROM embed_active_version v
  WHERE v.id = 1 AND v.index_version IS NOT NULL
    AND new.extract_status = 'ready' AND new.body_hash IS NOT NULL
    AND new.screened_hash = new.body_hash
  ON CONFLICT(stage, item_id) DO NOTHING;
END;

CREATE TRIGGER trg_items_owed_clear_au AFTER UPDATE OF status, tier ON items
WHEN (old.status = 'live' AND old.tier != 30) AND (new.status != 'live' OR new.tier = 30) BEGIN
  DELETE FROM work_owed WHERE item_id = new.id;
  DELETE FROM embed_rechunk_owed WHERE item_id = new.id;
END;

CREATE TRIGGER trg_items_owed_sort_au AFTER UPDATE OF authored_at, saved_at ON items
WHEN new.status = 'live' AND new.tier != 30
  AND COALESCE(old.authored_at, old.saved_at) != COALESCE(new.authored_at, new.saved_at) BEGIN
  UPDATE work_owed SET sort_ts = COALESCE(new.authored_at, new.saved_at) WHERE item_id = new.id;
  UPDATE embed_rechunk_owed SET sort_ts = COALESCE(new.authored_at, new.saved_at) WHERE item_id = new.id;
END;

CREATE TRIGGER trg_items_owed_extract_au AFTER UPDATE OF status, tier, extract_status ON items
WHEN old.status != new.status OR (old.tier = 30) != (new.tier = 30)
  OR old.extract_status != new.extract_status BEGIN
  DELETE FROM work_owed
  WHERE stage = 'extract' AND item_id = new.id
    AND NOT (new.status = 'live' AND new.tier != 30 AND new.extract_status = 'pending');

  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'extract', new.id, COALESCE(new.authored_at, new.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'extract'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'extract'), 0)
  WHERE new.status = 'live' AND new.tier != 30 AND new.extract_status = 'pending'
  ON CONFLICT(stage, item_id) DO NOTHING;
END;

CREATE TRIGGER trg_items_owed_screen_au AFTER UPDATE OF status, tier, extract_status, body_hash, screened_hash ON items
WHEN old.status != new.status OR (old.tier = 30) != (new.tier = 30)
  OR old.extract_status != new.extract_status
  OR old.body_hash IS NOT new.body_hash OR old.screened_hash IS NOT new.screened_hash BEGIN
  DELETE FROM work_owed
  WHERE stage = 'screen' AND item_id = new.id
    AND NOT (
      new.status = 'live' AND new.tier != 30 AND new.extract_status = 'ready'
      AND new.body_hash IS NOT NULL
      AND (new.screened_hash IS NULL OR new.screened_hash != new.body_hash)
    );

  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'screen', new.id, COALESCE(new.authored_at, new.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'screen'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'screen'), 0)
  WHERE new.status = 'live' AND new.tier != 30 AND new.extract_status = 'ready'
    AND new.body_hash IS NOT NULL
    AND (new.screened_hash IS NULL OR new.screened_hash != new.body_hash)
  ON CONFLICT(stage, item_id) DO NOTHING;
END;

CREATE TRIGGER trg_items_owed_judge_au AFTER UPDATE OF status, tier, tier_source, extract_status, body_hash, screened_hash ON items
WHEN old.status != new.status OR (old.tier = 30) != (new.tier = 30)
  OR old.tier_source != new.tier_source OR old.extract_status != new.extract_status
  OR old.body_hash IS NOT new.body_hash OR old.screened_hash IS NOT new.screened_hash BEGIN
  DELETE FROM work_owed
  WHERE stage = 'judge' AND item_id = new.id
    AND NOT (
      new.status = 'live' AND new.tier != 30 AND new.extract_status = 'ready'
      AND new.body_hash IS NOT NULL AND new.screened_hash = new.body_hash
      AND new.tier_source = 'pending'
    );

  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'judge', new.id, COALESCE(new.authored_at, new.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'judge'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'judge'), 0)
  WHERE new.status = 'live' AND new.tier != 30 AND new.extract_status = 'ready'
    AND new.body_hash IS NOT NULL AND new.screened_hash = new.body_hash
    AND new.tier_source = 'pending'
  ON CONFLICT(stage, item_id) DO NOTHING;
END;

CREATE TRIGGER trg_items_owed_embed_au AFTER UPDATE OF status, tier, extract_status, body_hash, screened_hash ON items
WHEN old.status != new.status OR (old.tier = 30) != (new.tier = 30)
  OR old.extract_status != new.extract_status
  OR old.body_hash IS NOT new.body_hash OR old.screened_hash IS NOT new.screened_hash BEGIN
  DELETE FROM work_owed
  WHERE stage = 'embed' AND item_id = new.id
    AND NOT (
      new.status = 'live' AND new.tier != 30 AND new.extract_status = 'ready'
      AND new.body_hash IS NOT NULL AND new.screened_hash = new.body_hash
    );

  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'embed', new.id, COALESCE(new.authored_at, new.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'embed'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = new.id AND wf.stage = 'embed'), 0)
  FROM embed_active_version v
  WHERE v.id = 1 AND v.index_version IS NOT NULL
    AND new.status = 'live' AND new.tier != 30 AND new.extract_status = 'ready'
    AND new.body_hash IS NOT NULL AND new.screened_hash = new.body_hash
    AND (
      old.body_hash IS NOT new.body_hash
      OR NOT EXISTS (
        SELECT 1 FROM chunk_members cm JOIN chunks c ON c.id = cm.chunk_id
        WHERE cm.item_id = new.id AND c.embedding IS NOT NULL
          AND c.index_version = v.index_version
      )
      OR EXISTS (
        SELECT 1 FROM chunk_members cm JOIN chunks c ON c.id = cm.chunk_id
        WHERE cm.item_id = new.id AND c.embedding IS NULL
          AND c.index_version = v.index_version
      )
    )
  ON CONFLICT(stage, item_id) DO NOTHING;
END;

CREATE TRIGGER trg_items_conv_move_owed_embed_au AFTER UPDATE OF conversation_id ON items
WHEN old.conversation_id IS NOT new.conversation_id BEGIN
  INSERT INTO embed_rechunk_owed(item_id, sort_ts, ready_at, parked)
  SELECT DISTINCT a.id, COALESCE(a.authored_at, a.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = a.id AND wf.stage = 'embed'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = a.id AND wf.stage = 'embed'), 0)
  FROM chunk_members cm
  JOIN chunks c ON c.id = cm.chunk_id
  JOIN items a ON a.id = c.item_id
  WHERE cm.item_id = new.id
    AND a.status = 'live' AND a.tier != 30
    AND a.extract_status = 'ready'
    AND a.body_hash IS NOT NULL AND a.screened_hash = a.body_hash
  ON CONFLICT(item_id) DO NOTHING;
END;

CREATE TRIGGER trg_cm_owed_embed_ai AFTER INSERT ON chunk_members BEGIN
  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'embed', i.id, COALESCE(i.authored_at, i.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = i.id AND wf.stage = 'embed'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = i.id AND wf.stage = 'embed'), 0)
  FROM chunks c
  JOIN items i ON i.id = new.item_id
  JOIN embed_active_version v ON v.id = 1
  WHERE c.id = new.chunk_id
    AND v.index_version IS NOT NULL AND c.index_version = v.index_version
    AND c.embedding IS NULL
    AND i.status = 'live' AND i.extract_status = 'ready'
    AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash AND i.tier != 30
  ON CONFLICT(stage, item_id) DO NOTHING;

  DELETE FROM work_owed
  WHERE stage = 'embed'
    AND item_id = new.item_id
    AND EXISTS (
      SELECT 1 FROM chunks c JOIN embed_active_version v ON v.id = 1
      WHERE c.id = new.chunk_id
        AND v.index_version IS NOT NULL AND c.index_version = v.index_version
        AND c.embedding IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM chunk_members cm2 JOIN chunks c2 ON c2.id = cm2.chunk_id
          WHERE cm2.item_id = new.item_id
            AND c2.embedding IS NULL AND c2.index_version = v.index_version
        )
    );
END;

CREATE TRIGGER trg_chunks_owed_embed_bd BEFORE DELETE ON chunks BEGIN
  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'embed', i.id, COALESCE(i.authored_at, i.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = i.id AND wf.stage = 'embed'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = i.id AND wf.stage = 'embed'), 0)
  FROM chunk_members cm
  JOIN items i ON i.id = cm.item_id
  JOIN embed_active_version v ON v.id = 1
  WHERE cm.chunk_id = old.id
    AND v.index_version IS NOT NULL AND old.index_version = v.index_version
    AND i.status = 'live' AND i.extract_status = 'ready'
    AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash AND i.tier != 30
    AND (
      NOT EXISTS (
        SELECT 1 FROM chunk_members cm2 JOIN chunks c2 ON c2.id = cm2.chunk_id
        WHERE cm2.item_id = i.id AND c2.id != old.id AND c2.embedding IS NOT NULL
          AND c2.index_version = v.index_version
      )
      OR EXISTS (
        SELECT 1 FROM chunk_members cm2 JOIN chunks c2 ON c2.id = cm2.chunk_id
        WHERE cm2.item_id = i.id AND c2.id != old.id AND c2.embedding IS NULL
          AND c2.index_version = v.index_version
      )
    )
  ON CONFLICT(stage, item_id) DO NOTHING;

  DELETE FROM work_owed
  WHERE stage = 'embed'
    AND old.embedding IS NULL
    AND EXISTS (
      SELECT 1 FROM embed_active_version v
      WHERE v.id = 1 AND v.index_version IS NOT NULL AND old.index_version = v.index_version
    )
    AND item_id IN (
      SELECT cm.item_id
      FROM chunk_members cm
      JOIN embed_active_version v ON v.id = 1
      WHERE cm.chunk_id = old.id AND v.index_version IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM chunk_members cm2 JOIN chunks c2 ON c2.id = cm2.chunk_id
          WHERE cm2.item_id = cm.item_id AND c2.id != old.id AND c2.embedding IS NOT NULL
            AND c2.index_version = v.index_version
        )
        AND NOT EXISTS (
          SELECT 1 FROM chunk_members cm2 JOIN chunks c2 ON c2.id = cm2.chunk_id
          WHERE cm2.item_id = cm.item_id AND c2.id != old.id AND c2.embedding IS NULL
            AND c2.index_version = v.index_version
        )
    );
END;

-- 10. WAL journal-clear debt, local-original removal debt, and media-cache removal debt
CREATE TABLE journal_state (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  clear_owed_since INTEGER
);
INSERT OR IGNORE INTO journal_state(id, clear_owed_since) VALUES (1, NULL);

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

CREATE TABLE originals_owed (
  account_id TEXT NOT NULL,
  item_id    TEXT NOT NULL,
  owed_since INTEGER NOT NULL,
  PRIMARY KEY (account_id, item_id)
) WITHOUT ROWID;

CREATE TRIGGER trg_items_orig_owed_au AFTER UPDATE OF original ON items
WHEN json_extract(old.original, '$.kind') = 'local'
  AND (new.original IS NULL OR json_extract(new.original, '$.kind') != 'local') BEGIN
  INSERT INTO originals_owed(account_id, item_id, owed_since)
  VALUES (old.account_id, old.id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
  ON CONFLICT(account_id, item_id) DO NOTHING;
END;

CREATE TRIGGER trg_items_orig_owed_ad AFTER DELETE ON items
WHEN json_extract(old.original, '$.kind') = 'local' BEGIN
  INSERT INTO originals_owed(account_id, item_id, owed_since)
  VALUES (old.account_id, old.id, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
  ON CONFLICT(account_id, item_id) DO NOTHING;
END;

CREATE TRIGGER trg_items_orig_cancel_ai AFTER INSERT ON items
WHEN json_extract(new.original, '$.kind') = 'local' BEGIN
  DELETE FROM originals_owed WHERE account_id = new.account_id AND item_id = new.id;
END;

CREATE TRIGGER trg_items_orig_cancel_au AFTER UPDATE OF original ON items
WHEN json_extract(new.original, '$.kind') = 'local' BEGIN
  DELETE FROM originals_owed WHERE account_id = new.account_id AND item_id = new.id;
END;

CREATE TABLE media_owed (
  sha256     TEXT PRIMARY KEY,
  owed_since INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TRIGGER trg_chunks_media_owed_ad AFTER DELETE ON chunks
WHEN old.media_sha256 IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM chunks WHERE media_sha256 = old.media_sha256) BEGIN
  INSERT INTO media_owed(sha256, owed_since)
  VALUES (old.media_sha256, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
  ON CONFLICT(sha256) DO NOTHING;
END;

CREATE TRIGGER trg_chunks_media_owed_au AFTER UPDATE OF media_sha256 ON chunks
WHEN old.media_sha256 IS NOT NULL
  AND old.media_sha256 IS NOT new.media_sha256
  AND NOT EXISTS (SELECT 1 FROM chunks WHERE media_sha256 = old.media_sha256) BEGIN
  INSERT INTO media_owed(sha256, owed_since)
  VALUES (old.media_sha256, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER))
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

-- 11. Indexes
CREATE INDEX idx_chunk_members_item ON chunk_members(item_id, chunk_id);
CREATE INDEX idx_chunks_item_id ON chunks(item_id, chunk_index);
CREATE INDEX idx_chunks_media_sha256 ON chunks(media_sha256) WHERE media_sha256 IS NOT NULL;
CREATE INDEX idx_chunks_vec_ver ON chunks(index_version) WHERE embedding IS NOT NULL;
CREATE INDEX idx_work_owed_now ON work_owed(stage, sort_ts DESC, item_id DESC) WHERE parked = 0 AND ready_at = 0;
CREATE INDEX idx_work_owed_retry ON work_owed(stage, ready_at ASC, sort_ts DESC, item_id DESC) WHERE parked = 0 AND ready_at > 0;
CREATE INDEX idx_embed_rechunk_owed_now ON embed_rechunk_owed(sort_ts DESC, item_id DESC) WHERE parked = 0 AND ready_at = 0;
CREATE INDEX idx_embed_rechunk_owed_retry ON embed_rechunk_owed(ready_at ASC, sort_ts DESC, item_id DESC) WHERE parked = 0 AND ready_at > 0;
CREATE INDEX idx_items_live_saved ON items(saved_at DESC, id DESC) WHERE status = 'live' AND tier != 30;
CREATE INDEX idx_items_live_authored ON items(COALESCE(authored_at, saved_at) DESC, id DESC) WHERE status = 'live' AND tier != 30;
CREATE INDEX idx_items_conv_time ON items(conversation_id, COALESCE(authored_at, saved_at) DESC, id DESC) WHERE status = 'live' AND tier != 30;
CREATE INDEX idx_items_parent ON items(parent_item_id) WHERE parent_item_id IS NOT NULL;
CREATE INDEX idx_items_account ON items(account_id) WHERE status = 'live';
CREATE INDEX idx_items_source ON items(source) WHERE status = 'live';
CREATE INDEX idx_items_sender ON items(sender_identity_id) WHERE status = 'live' AND tier != 30;
CREATE INDEX idx_item_folders_folder ON item_folders(folder_id, item_id);
CREATE INDEX idx_item_folders_folder_listing ON item_folders(folder_id, listing);
CREATE INDEX idx_item_people_person ON item_people(person_id, item_id);
CREATE INDEX idx_edges_dst ON edges(dst_id) WHERE dst_id IS NOT NULL;
CREATE INDEX idx_edges_unresolved ON edges(account_id, dst_external_id) WHERE dst_id IS NULL;
CREATE INDEX idx_identities_person ON identities(person_id);
CREATE UNIQUE INDEX idx_identities_strong_key ON identities(kind, value_norm) WHERE kind IN (__STRONG_IDENTITY_KINDS__);
CREATE UNIQUE INDEX idx_identities_weak_key ON identities(source, kind, value_norm) WHERE kind NOT IN (__STRONG_IDENTITY_KINDS__);
CREATE INDEX idx_identities_person_best_name ON identities(person_id, (__NAME_SOURCE_RANK_SQL__) DESC, created_at ASC) WHERE display_name IS NOT NULL AND TRIM(display_name) != '';
CREATE UNIQUE INDEX idx_people_single_owner ON people(is_owner) WHERE is_owner = 1;
CREATE INDEX idx_conversations_account ON conversations(account_id, last_item_at DESC);
CREATE INDEX idx_conversations_parent ON conversations(parent_conversation_id) WHERE parent_conversation_id IS NOT NULL;
CREATE INDEX idx_conversation_aliases_conv ON conversation_aliases(conversation_id);
CREATE INDEX idx_folders_account ON folders(account_id, name);
CREATE INDEX idx_folders_parent ON folders(parent_folder_id) WHERE parent_folder_id IS NOT NULL;
CREATE INDEX idx_spending_bucket_day ON spending(bucket, day_utc);
CREATE INDEX idx_changes_undoable ON changes(created_at DESC) WHERE undone_at IS NULL;
