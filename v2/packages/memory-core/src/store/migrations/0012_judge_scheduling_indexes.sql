-- Partial covering indexes for O(limit) judge lane scheduling (short vs long, per-source,
-- per-conversation, and per-account priority) without scanning already-judged rows.

CREATE INDEX IF NOT EXISTS idx_items_judge_source_lane
  ON items(source, (body_chars > 2000), COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'ready' AND tier_source = 'pending' AND screened_hash = body_hash;

CREATE INDEX IF NOT EXISTS idx_items_judge_conv_lane
  ON items(conversation_id, (body_chars > 2000), COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'ready' AND tier_source = 'pending' AND screened_hash = body_hash AND conversation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_items_judge_account_lane
  ON items(account_id, (body_chars > 2000), COALESCE(authored_at, saved_at) DESC, id DESC)
  WHERE status = 'live' AND tier != 30 AND extract_status = 'ready' AND tier_source = 'pending' AND screened_hash = body_hash;
