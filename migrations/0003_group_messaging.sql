-- PECONNECT Group Messaging
-- Additive migration: preserves all existing tables.

CREATE TABLE IF NOT EXISTS group_chats (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 60),
    description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_message_at TEXT,
    is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);

CREATE TABLE IF NOT EXISTS group_members (
    group_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
    joined_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_read_at TEXT,
    left_at TEXT,
    added_by TEXT,
    PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS group_messages (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    body TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 5000),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    edited_at TEXT,
    deleted_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_group_members_user
ON group_members(user_id, group_id);

CREATE INDEX IF NOT EXISTS idx_group_messages_created
ON group_messages(group_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_group_chats_last_message
ON group_chats(last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_group_members_active
ON group_members(group_id, left_at, user_id);
