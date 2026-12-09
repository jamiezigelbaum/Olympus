-- 0007: Stored UTF-16 character length of items.body_text (L0 Amendment 30, part A).
-- Does not alter any existing column of 0001_initial.sql.

ALTER TABLE items ADD COLUMN body_chars INTEGER NOT NULL DEFAULT 0;

UPDATE items SET body_chars = utf16_len(body_text) WHERE body_text IS NOT NULL;
