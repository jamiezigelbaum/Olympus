-- 0005: Chunk member unit visibility in `chunk_effective_levels` and re-chunk work owed
-- when a chunk member moves to another conversation (Job C).
-- Does not alter any column of 0001_initial.sql.

-- 1. Compute protected (tier > Private) member unit identities alongside `effective_tier`
--    in the same view so every scoped chunk read evaluates all members in one statement.
DROP VIEW IF EXISTS chunk_effective_levels;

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

-- 2. Moving an item to another conversation with no text change writes embed/re-chunk
--    work owed for the anchor of every chunk holding it, in the same transaction.
CREATE TRIGGER trg_items_conv_move_owed_embed_au AFTER UPDATE OF conversation_id ON items
WHEN old.conversation_id IS NOT new.conversation_id BEGIN
  INSERT INTO work_owed(stage, item_id, sort_ts, ready_at, parked)
  SELECT DISTINCT 'embed', a.id, COALESCE(a.authored_at, a.saved_at),
         COALESCE((SELECT wf.next_attempt_at FROM work_failures wf WHERE wf.item_id = a.id AND wf.stage = 'embed'), 0),
         COALESCE((SELECT wf.parked FROM work_failures wf WHERE wf.item_id = a.id AND wf.stage = 'embed'), 0)
  FROM chunk_members cm
  JOIN chunks c ON c.id = cm.chunk_id
  JOIN items a ON a.id = c.item_id
  JOIN embed_active_version v ON v.id = 1
  WHERE cm.item_id = new.id
    AND v.index_version IS NOT NULL
    AND a.status = 'live' AND a.tier != 30
    AND a.extract_status = 'ready'
    AND a.body_hash IS NOT NULL AND a.screened_hash = a.body_hash
  ON CONFLICT(stage, item_id) DO NOTHING;
END;
