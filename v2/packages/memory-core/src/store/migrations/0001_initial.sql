CREATE TABLE schema_version (
  version     INTEGER PRIMARY KEY,
  applied_at  INTEGER NOT NULL
);

-- 1. Connected source accounts (R11, R34: plain string source/part, no closed enum)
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

-- 2. Conversations (R40: parent_conversation_id for Telegram forum topics)
CREATE TABLE conversations (
  id                     TEXT PRIMARY KEY,
  account_id             TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id            TEXT NOT NULL,
  parent_conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  kind                   TEXT NOT NULL, -- 'dm'|'group'|'channel'|'thread'|'topic'
  title                  TEXT NOT NULL,
  last_item_at           INTEGER,
  metadata_json          TEXT NOT NULL DEFAULT '{}',
  UNIQUE (account_id, external_id)
);

-- 3. Groupings: folders, labels, tags, notebooks (R11: sync_mode nullable -> inherit)
CREATE TABLE folders (
  id               TEXT PRIMARY KEY,
  account_id       TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  external_id      TEXT NOT NULL,
  grouping_kind    TEXT NOT NULL DEFAULT 'folder', -- 'folder'|'label'|'tag'|'notebook'
  name             TEXT NOT NULL,
  parent_folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  path             TEXT,
  sync_mode        TEXT CHECK (sync_mode IN ('full','names_only','skip')), -- NULL = inherit
  metadata_json    TEXT NOT NULL DEFAULT '{}',
  UNIQUE (account_id, grouping_kind, external_id)
);

-- 4. People and identities (R41, R42)
CREATE TABLE people (
  id           TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_owner     INTEGER NOT NULL DEFAULT 0,
  is_exchanged INTEGER NOT NULL DEFAULT 0, -- 1 if exchanged, shared chat, or in address book
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);

CREATE TABLE identities (
  id           TEXT PRIMARY KEY,
  person_id    TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL, -- 'phone'|'email'|'whatsapp_lid'|'handle'|'provider_id'
  value_norm   TEXT NOT NULL,
  display_name TEXT,
  name_source  TEXT NOT NULL DEFAULT 'raw' CHECK (name_source IN ('contact','profile','raw')),
  is_shared    INTEGER NOT NULL DEFAULT 0, -- role/shared addresses never auto-link
  link_reason  TEXT NOT NULL,
  source       TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (kind, value_norm)
);

-- "Not the same" stored on whole-person pairs so transitive links never merge them (R41, sec 8)
CREATE TABLE people_exclusions (
  person_a_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  person_b_id TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (person_a_id, person_b_id),
  CHECK (person_a_id < person_b_id)
);

-- 5. Authoritative items table (R6, R8, R13, R35, R40, R42)
CREATE TABLE items (
  id                 TEXT PRIMARY KEY, -- deterministic hash of (account_id, external_id)
  account_id         TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  source             TEXT NOT NULL,
  part               TEXT NOT NULL DEFAULT 'default',
  external_id        TEXT NOT NULL,
  parent_item_id     TEXT REFERENCES items(id) ON DELETE CASCADE,
  conversation_id    TEXT REFERENCES conversations(id) ON DELETE SET NULL,
  media_kind         TEXT NOT NULL, -- 'text'|'audio'|'image'|'document'|'bookmark'|'email'|'video'
  message_kind       TEXT NOT NULL DEFAULT 'message', -- 'message'|'reaction'|'edit'|'system'
  title              TEXT,
  sender_identity_id TEXT REFERENCES identities(id) ON DELETE SET NULL,
  is_from_me         INTEGER NOT NULL DEFAULT 0, -- from source flag only (R42)
  forwarded_from     TEXT,
  quoted_author      TEXT,
  canonical_url      TEXT,
  body_text          TEXT, -- NULL when tier=30, names_only, or extract_status!='ready'
  body_hash          TEXT,
  authored_at        INTEGER,
  saved_at           INTEGER NOT NULL, -- monotonic, NEVER overwritten on reconcile
  saved_at_estimated INTEGER NOT NULL DEFAULT 0, -- 1 for archive-migrated bookmarks (R3)
  updated_at         INTEGER NOT NULL,
  status             TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live','superseded','deleted')),
  superseded_by      TEXT REFERENCES items(id) ON DELETE SET NULL,
  deleted_at         INTEGER,
  tier               INTEGER NOT NULL DEFAULT 10 CHECK (tier IN (0, 10, 20, 30)),
  tier_source        TEXT NOT NULL DEFAULT 'pending'
                     CHECK (tier_source IN ('pending','owner_rule','judge','manual','secret_screen')),
  tier_model         TEXT,
  judge_version      TEXT, -- prompt_hash + model short name (R40)
  judged_hash        TEXT,
  judged_at          INTEGER,
  screened_hash      TEXT,
  extract_status     TEXT NOT NULL DEFAULT 'pending'
                     CHECK (extract_status IN ('pending','ready','failed','skipped')),
  extract_partial    INTEGER NOT NULL DEFAULT 0, -- 1 if read in part (P14)
  extract_model      TEXT, -- transcribe/see model short name (R46)
  extract_error      TEXT,
  metadata_json      TEXT NOT NULL DEFAULT '{}',
  UNIQUE (account_id, external_id)
);

CREATE TABLE item_folders (
  item_id   TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  folder_id TEXT NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  added_at  INTEGER NOT NULL,
  PRIMARY KEY (item_id, folder_id)
);

CREATE TABLE item_people (
  item_id    TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  person_id  TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('sender','recipient','participant','owner_tagged')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, person_id, role)
);

-- 6. Derived chunks, chat stretches, and photo columns (R35, R50)
CREATE TABLE chunks (
  id              TEXT PRIMARY KEY,
  item_id         TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  last_item_id    TEXT REFERENCES items(id) ON DELETE CASCADE, -- non-NULL for chat stretches (R35)
  chunk_index     INTEGER NOT NULL,
  start_char      INTEGER NOT NULL DEFAULT 0, -- offsets into items.body_text (R50)
  end_char        INTEGER NOT NULL DEFAULT 0,
  heading         TEXT,
  text            TEXT NOT NULL,
  text_hash       TEXT NOT NULL,
  media_path      TEXT,   -- relative filename <sha256>.jpg inside media-cache (R50)
  media_sha256    TEXT,   -- SHA-256 of prepared JPEG (R50)
  embedding       BLOB,
  embedding_model TEXT,
  embedding_dim   INTEGER,
  index_version   TEXT NOT NULL, -- chunker_version + embedding_model (R35)
  created_at      INTEGER NOT NULL
);
-- SQLite treats NULLs as distinct in a UNIQUE constraint, and last_item_id is NULL for
-- every chunk that is not a chat stretch, so uniqueness is an expression index (Gate 0 close).
CREATE UNIQUE INDEX idx_chunks_identity ON chunks(item_id, COALESCE(last_item_id, ''), chunk_index);

-- 7. Deterministic reply edges ONLY; NO stored tier (R10)
CREATE TABLE edges (
  src_id          TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  account_id      TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  dst_external_id TEXT NOT NULL, -- allows out-of-order sync before target exists
  dst_id          TEXT REFERENCES items(id) ON DELETE SET NULL,
  kind            TEXT NOT NULL DEFAULT 'replies_to' CHECK (kind IN ('replies_to')),
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (src_id, dst_external_id, kind)
);

-- 8. Owner rules as numeric levels over groupings, resolved only by the store (R8, R12, R15, R29, R40)
CREATE TABLE owner_rules (
  id            TEXT PRIMARY KEY,
  target_kind   TEXT NOT NULL CHECK (target_kind IN ('source','account','folder','conversation','label','tag','notebook','person','item')),
  target_id     TEXT NOT NULL, -- stable source grouping id, person_id, or item_id
  rule_kind     TEXT NOT NULL CHECK (rule_kind IN ('tier','person_about','person_correction')),
  tier          INTEGER CHECK (tier IN (0, 10, 20, 30)),
  value_json    TEXT NOT NULL DEFAULT '{}',
  source_origin TEXT NOT NULL CHECK (source_origin IN ('dashboard','agent','migrator')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  UNIQUE (target_kind, target_id, rule_kind)
);

-- 9. Failure tracking for derived queue (R9; empty when healthy)
CREATE TABLE work_failures (
  item_id         TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  stage           TEXT NOT NULL CHECK (stage IN ('extract','screen','judge','embed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT NOT NULL,
  parked          INTEGER NOT NULL DEFAULT 0, -- 1 when attempts >= WORK_MAX_ATTEMPTS
  PRIMARY KEY (item_id, stage)
);

-- 10. Undo ledger (R41, R50)
CREATE TABLE changes (
  id          TEXT PRIMARY KEY,
  actor       TEXT NOT NULL, -- 'owner_agent'|'owner_dashboard'|'owner_cli'
  op          TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  before_json TEXT NOT NULL,
  after_json  TEXT NOT NULL,
  undone_at   INTEGER,
  created_at  INTEGER NOT NULL
);

-- 11. Cross-provider and source spending ledger (R3, R43, R50)
CREATE TABLE spending (
  id               TEXT PRIMARY KEY,
  bucket           TEXT NOT NULL, -- e.g. 'x.bookmarks', 'x.posts', 'venice', 'tinfoil', 'phala'
  job              TEXT,          -- 'sync'|'sort'|'answer'|'embed'|'rerank'|'transcribe'|'see'
  model_short_name TEXT,
  day_utc          TEXT NOT NULL, -- YYYY-MM-DD
  cost_microusd    INTEGER NOT NULL,
  units            INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
);
