-- 0006: Vector scan index, separated recorded re-chunk debt (`embed_rechunk_owed`),
-- and single-owner constraint on `people` (M0 test 2a, recorded debt rule, L0 Amendment 29).
-- Does not alter any column of 0001_initial.sql.

-- 1. Partial index ordering embedded chunks by (index_version, rowid) for paged exact scan.
CREATE INDEX idx_chunks_vec_ver
  ON chunks(index_version)
  WHERE embedding IS NOT NULL;

-- 2. Recorded embed re-chunk debt, kept apart from recomputable coverage rows in `work_owed`.
--    One statement writes it (when a chunk member moves conversation); one statement removes it
--    (the anchor's chunk write in `writeChunksForItem`). No coverage recomputation touches it.
CREATE TABLE embed_rechunk_owed (
  item_id  TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  sort_ts  INTEGER NOT NULL,
  ready_at INTEGER NOT NULL DEFAULT 0,
  parked   INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE INDEX idx_embed_rechunk_owed_now
  ON embed_rechunk_owed(sort_ts DESC, item_id DESC)
  WHERE parked = 0 AND ready_at = 0;

CREATE INDEX idx_embed_rechunk_owed_retry
  ON embed_rechunk_owed(ready_at ASC, sort_ts DESC, item_id DESC)
  WHERE parked = 0 AND ready_at > 0;

DROP TRIGGER IF EXISTS trg_items_conv_move_owed_embed_au;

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

CREATE TRIGGER trg_wf_rechunk_ai AFTER INSERT ON work_failures
WHEN new.stage = 'embed' BEGIN
  UPDATE embed_rechunk_owed
  SET ready_at = new.next_attempt_at, parked = new.parked
  WHERE item_id = new.item_id;
END;

CREATE TRIGGER trg_wf_rechunk_au AFTER UPDATE OF next_attempt_at, parked ON work_failures
WHEN new.stage = 'embed' BEGIN
  UPDATE embed_rechunk_owed
  SET ready_at = new.next_attempt_at, parked = new.parked
  WHERE item_id = new.item_id;
END;

CREATE TRIGGER trg_wf_rechunk_ad AFTER DELETE ON work_failures
WHEN old.stage = 'embed' BEGIN
  UPDATE embed_rechunk_owed
  SET ready_at = 0, parked = 0
  WHERE item_id = old.item_id;
END;

CREATE TRIGGER trg_items_rechunk_sort_au AFTER UPDATE OF authored_at, saved_at ON items
WHEN new.status = 'live' AND new.tier != 30
  AND COALESCE(old.authored_at, old.saved_at) != COALESCE(new.authored_at, new.saved_at) BEGIN
  UPDATE embed_rechunk_owed
  SET sort_ts = COALESCE(new.authored_at, new.saved_at)
  WHERE item_id = new.id;
END;

CREATE TRIGGER trg_items_rechunk_clear_au AFTER UPDATE OF status, tier ON items
WHEN (old.status = 'live' AND old.tier != 30) AND (new.status != 'live' OR new.tier = 30) BEGIN
  DELETE FROM embed_rechunk_owed WHERE item_id = new.id;
END;

INSERT OR IGNORE INTO embed_rechunk_owed(item_id, sort_ts, ready_at, parked)
SELECT DISTINCT a.id, COALESCE(a.authored_at, a.saved_at),
       COALESCE(wf.next_attempt_at, 0), COALESCE(wf.parked, 0)
FROM chunks c
JOIN chunk_members cm ON cm.chunk_id = c.id
JOIN items a ON a.id = c.item_id
JOIN items m ON m.id = cm.item_id
LEFT JOIN work_failures wf ON wf.item_id = a.id AND wf.stage = 'embed'
WHERE m.id != a.id
  AND (a.conversation_id IS NULL OR m.conversation_id IS NOT a.conversation_id)
  AND a.status = 'live' AND a.tier != 30
  AND a.extract_status = 'ready'
  AND a.body_hash IS NOT NULL AND a.screened_hash = a.body_hash;

-- 3. At most one owner row in `people` (L0 Amendment 29).
CREATE UNIQUE INDEX idx_people_single_owner
  ON people(is_owner)
  WHERE is_owner = 1;
