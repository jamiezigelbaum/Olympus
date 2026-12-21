-- Global and media-kind partial indexes for dated-first newest_authored / oldest_authored
-- sorts and media_kind-filtered counts/listings (eliminates 1.3-1.8s full-table scans on 1.5M+ items).
CREATE INDEX IF NOT EXISTS idx_items_live_authored_dated
  ON items((authored_at IS NULL) ASC, COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30;

CREATE INDEX IF NOT EXISTS idx_items_media_authored_dated
  ON items(media_kind, (authored_at IS NULL) ASC, COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30;
