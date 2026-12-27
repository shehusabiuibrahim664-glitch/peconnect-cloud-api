-- PECONNECT Group Security Improvements
-- Track the exact latest message read by each group member.
ALTER TABLE group_members
ADD COLUMN last_read_message_id TEXT;

UPDATE group_members
SET last_read_message_id = (
    SELECT m.id
    FROM group_messages m
    WHERE m.group_id = group_members.group_id
      AND group_members.last_read_at IS NOT NULL
      AND m.created_at <= group_members.last_read_at
    ORDER BY m.created_at DESC, m.id DESC
    LIMIT 1
)
WHERE last_read_at IS NOT NULL;
