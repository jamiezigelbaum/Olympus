-- 0011: Store optional participant join timestamp (epoch ms) on conversation_participants.
ALTER TABLE conversation_participants ADD COLUMN joined_at INTEGER;
