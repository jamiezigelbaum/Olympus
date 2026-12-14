-- Versioned self-healing ingestion reconciler state, requeue cap tracking,
-- and partial covering indexes for fast completeness audits at 1M+ items.

ALTER TABLE work_failures ADD COLUMN requeue_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE work_failures ADD COLUMN last_reconciled_version TEXT;

CREATE TABLE IF NOT EXISTS ingestion_reconcile_state (
  id                 INTEGER PRIMARY KEY CHECK (id = 1),
  extractor_version  TEXT NOT NULL DEFAULT '',
  reconciler_version INTEGER NOT NULL DEFAULT 0,
  last_reconciled_at INTEGER,
  last_summary_json  TEXT NOT NULL DEFAULT '{}'
);

INSERT OR IGNORE INTO ingestion_reconcile_state(
  id, extractor_version, reconciler_version, last_reconciled_at, last_summary_json
) VALUES (1, '', 0, NULL, '{}');

CREATE INDEX IF NOT EXISTS idx_items_skipped_silent
  ON items(id)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'skipped' AND extract_error IS NULL;

CREATE INDEX IF NOT EXISTS idx_items_skipped_with_orig
  ON items(source, media_kind, extract_error)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'skipped' AND original IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_items_failed_with_orig
  ON items(extract_error, id)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'failed' AND original IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_folders_parent_sync
  ON folders(parent_folder_id, sync_mode);
