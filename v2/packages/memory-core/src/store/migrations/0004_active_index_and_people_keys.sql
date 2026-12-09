-- 0004: Active index version embed triggers and split strong/weak identity keys
-- (L0 Amendment 25, Fix 3 fourth statement).
-- Does not alter any column of 0001_initial.sql.
-- Note: `migrate.ts` replaces `__STRONG_IDENTITY_KINDS__` with the SQL list from
-- `STRONG_IDENTITY_KINDS` in `types.ts` and disables/re-enables foreign_keys around
-- this migration so existing `items.sender_identity_id` links are preserved.

-- 1. Embed work_owed triggers require a non-NULL active index version and exact version match.
DROP TRIGGER IF EXISTS trg_items_owed_ai;
DROP TRIGGER IF EXISTS trg_items_owed_embed_au;
DROP TRIGGER IF EXISTS trg_cm_owed_embed_ai;
DROP TRIGGER IF EXISTS trg_chunks_owed_embed_bd;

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

CREATE TRIGGER trg_cm_owed_embed_ai AFTER INSERT ON chunk_members BEGIN
  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT 'embed', i.id, COALESCE(i.authored_at, i.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = i.id AND wf.stage = 'embed'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = i.id AND wf.stage = 'embed'), 0)
  FROM chunks c
  JOIN items i ON i.id = new.item_id
  JOIN embed_active_version v ON v.id = 1
  WHERE c.id = new.chunk_id
    AND v.index_version IS NOT NULL
    AND c.index_version = v.index_version
    AND c.embedding IS NULL
    AND i.status = 'live' AND i.extract_status = 'ready'
    AND i.body_hash IS NOT NULL AND i.screened_hash = i.body_hash AND i.tier != 30
  ON CONFLICT(stage, item_id) DO NOTHING;

  DELETE FROM work_owed
  WHERE stage = 'embed'
    AND item_id = new.item_id
    AND EXISTS (
      SELECT 1
      FROM chunks c
      JOIN embed_active_version v ON v.id = 1
      WHERE c.id = new.chunk_id
        AND v.index_version IS NOT NULL
        AND c.index_version = v.index_version
        AND c.embedding IS NOT NULL
        AND NOT EXISTS (
          SELECT 1
          FROM chunk_members cm2
          JOIN chunks c2 ON c2.id = cm2.chunk_id
          WHERE cm2.item_id = new.item_id
            AND c2.embedding IS NULL
            AND c2.index_version = v.index_version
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
    AND v.index_version IS NOT NULL
    AND old.index_version = v.index_version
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
      WHERE cm.chunk_id = old.id
        AND v.index_version IS NOT NULL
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

-- With no active index version set, the embed stage owes nothing.
DELETE FROM work_owed
WHERE stage = 'embed'
  AND EXISTS (SELECT 1 FROM embed_active_version WHERE id = 1 AND index_version IS NULL);

-- 2. Rebuild `identities` without table-level UNIQUE(kind, value_norm) and enforce
--    strong (kind, value_norm) vs weak (source, kind, value_norm) via partial unique indexes.
DROP TRIGGER IF EXISTS trg_identities_names_ai;
DROP TRIGGER IF EXISTS trg_identities_names_au;
DROP TRIGGER IF EXISTS trg_identities_names_ad;

CREATE TABLE identities_v4 (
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

INSERT INTO identities_v4(
  id, person_id, kind, value_norm, display_name, name_source,
  is_shared, link_reason, source, created_at, updated_at
)
SELECT
  id, person_id, kind, value_norm, display_name, name_source,
  is_shared, link_reason, source, created_at, updated_at
FROM identities;

DROP TABLE identities;
ALTER TABLE identities_v4 RENAME TO identities;

CREATE INDEX idx_identities_person ON identities(person_id);
CREATE UNIQUE INDEX idx_identities_strong_key
  ON identities(kind, value_norm)
  WHERE kind IN (__STRONG_IDENTITY_KINDS__);
CREATE UNIQUE INDEX idx_identities_weak_key
  ON identities(source, kind, value_norm)
  WHERE kind NOT IN (__STRONG_IDENTITY_KINDS__);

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
