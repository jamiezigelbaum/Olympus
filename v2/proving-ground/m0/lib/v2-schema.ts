/**
 * Olympus 2.0 authoritative schema DDL (from plan section 3.1) for Tests 1b, 2b, and 11.
 */
export const V2_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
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

CREATE TABLE IF NOT EXISTS conversations (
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

CREATE TABLE IF NOT EXISTS folders (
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

CREATE TABLE IF NOT EXISTS people (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_owner     INTEGER NOT NULL DEFAULT 0,
  is_exchanged INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS identities (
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
  updated_at   INTEGER NOT NULL,
  UNIQUE (kind, value_norm)
);

CREATE TABLE IF NOT EXISTS items (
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
  UNIQUE (account_id, external_id)
);

CREATE TABLE IF NOT EXISTS item_folders (
  item_id   TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  added_at  INTEGER NOT NULL,
  PRIMARY KEY (item_id, folder_id)
);

CREATE TABLE IF NOT EXISTS chunks (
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

CREATE UNIQUE INDEX IF NOT EXISTS idx_chunks_identity ON chunks(item_id, COALESCE(last_item_id, ''), chunk_index);
CREATE INDEX IF NOT EXISTS idx_items_account_tier ON items(account_id, tier);
CREATE INDEX IF NOT EXISTS idx_items_source_saved ON items(source, saved_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_tier_saved ON items(tier, saved_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_parent_item ON items(parent_item_id) WHERE parent_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_items_superseded_by ON items(superseded_by) WHERE superseded_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_item_folders_folder ON item_folders(folder_id, item_id);
CREATE INDEX IF NOT EXISTS idx_chunks_item ON chunks(item_id);
CREATE INDEX IF NOT EXISTS idx_chunks_last_item ON chunks(last_item_id) WHERE last_item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_account ON conversations(account_id);
CREATE INDEX IF NOT EXISTS idx_folders_account ON folders(account_id);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED,
  item_id UNINDEXED,
  title,
  text,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TABLE IF NOT EXISTS owner_rules (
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

CREATE TABLE IF NOT EXISTS work_failures (
  item_id         TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  stage           TEXT NOT NULL CHECK (stage IN ('extract','screen','judge','embed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT NOT NULL,
  parked          INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (item_id, stage)
);

CREATE TABLE IF NOT EXISTS changes (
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

CREATE TABLE IF NOT EXISTS spending (
  id               TEXT PRIMARY KEY,
  bucket           TEXT NOT NULL,
  job              TEXT,
  model_short_name TEXT,
  day_utc          TEXT NOT NULL,
  cost_microusd    INTEGER NOT NULL,
  units            INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
);
`;
