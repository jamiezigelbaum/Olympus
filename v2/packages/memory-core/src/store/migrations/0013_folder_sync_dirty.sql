-- Track whether any folder sync_mode or parent_folder_id changed since the last
-- ingestion reconciliation so normal engine restarts do not re-scan all items
-- looking for promoted names_only skips.

ALTER TABLE ingestion_reconcile_state ADD COLUMN folder_sync_dirty INTEGER NOT NULL DEFAULT 1;
