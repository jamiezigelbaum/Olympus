-- Force chunk_members -> chunks join direction in embed work_owed triggers so
-- SQLite seeks idx_chunk_members_item(item_id) instead of scanning idx_chunks_vec_ver.

DROP TRIGGER IF EXISTS trg_items_owed_embed_au;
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
        SELECT 1 FROM chunk_members cm CROSS JOIN chunks c ON c.id = cm.chunk_id
        WHERE cm.item_id = new.id AND c.embedding IS NOT NULL
          AND c.index_version = v.index_version
      )
      OR EXISTS (
        SELECT 1 FROM chunk_members cm CROSS JOIN chunks c ON c.id = cm.chunk_id
        WHERE cm.item_id = new.id AND c.embedding IS NULL
          AND c.index_version = v.index_version
      )
    )
  ON CONFLICT(stage, item_id) DO NOTHING;
END;

DROP TRIGGER IF EXISTS trg_cm_owed_embed_ai;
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
          SELECT 1 FROM chunk_members cm2 CROSS JOIN chunks c2 ON c2.id = cm2.chunk_id
          WHERE cm2.item_id = new.item_id
            AND c2.embedding IS NULL AND c2.index_version = v.index_version
        )
    );
END;

DROP TRIGGER IF EXISTS trg_chunks_owed_embed_bd;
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
        SELECT 1 FROM chunk_members cm2 CROSS JOIN chunks c2 ON c2.id = cm2.chunk_id
        WHERE cm2.item_id = i.id AND c2.id != old.id AND c2.embedding IS NOT NULL
          AND c2.index_version = v.index_version
      )
      OR EXISTS (
        SELECT 1 FROM chunk_members cm2 CROSS JOIN chunks c2 ON c2.id = cm2.chunk_id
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
          SELECT 1 FROM chunk_members cm2 CROSS JOIN chunks c2 ON c2.id = cm2.chunk_id
          WHERE cm2.item_id = cm.item_id AND c2.id != old.id AND c2.embedding IS NOT NULL
            AND c2.index_version = v.index_version
        )
        AND NOT EXISTS (
          SELECT 1 FROM chunk_members cm2 CROSS JOIN chunks c2 ON c2.id = cm2.chunk_id
          WHERE cm2.item_id = cm.item_id AND c2.id != old.id AND c2.embedding IS NULL
            AND c2.index_version = v.index_version
        )
    );
END;
