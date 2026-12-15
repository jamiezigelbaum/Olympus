-- 0010: First-class conversation participant rosters (live roster + observed senders).

CREATE TABLE IF NOT EXISTS conversation_participants (
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  person_id       TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role            TEXT NOT NULL DEFAULT 'member'
    CHECK (role IN ('owner','admin','member')),
  source          TEXT NOT NULL DEFAULT 'observed'
    CHECK (source IN ('roster','observed')),
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, person_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_conv_participants_person
  ON conversation_participants(person_id);
