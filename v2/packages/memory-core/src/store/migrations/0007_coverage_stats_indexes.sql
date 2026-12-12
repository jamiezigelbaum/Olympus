-- Partial covering indexes for fast O(pending) coverage stats (status & answer).
-- Keeps `olympus status` and `getCoverageStats` sub-100ms even at 1M+ items.

CREATE INDEX IF NOT EXISTS idx_items_pending_extract
  ON items(account_id)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'pending';

CREATE INDEX IF NOT EXISTS idx_items_failed_extract
  ON items(account_id)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'failed';

CREATE INDEX IF NOT EXISTS idx_items_partial_extract
  ON items(account_id)
  WHERE status = 'live' AND tier != 30 AND extract_partial = 1;

CREATE INDEX IF NOT EXISTS idx_items_pending_judge
  ON items(account_id)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'ready' AND tier_source = 'pending' AND screened_hash = body_hash;
