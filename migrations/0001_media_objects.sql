CREATE TABLE IF NOT EXISTS media_objects (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE,
    media_type TEXT NOT NULL
        CHECK (media_type IN ('image', 'video')),
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    purpose TEXT NOT NULL
        CHECK (purpose IN (
            'profile',
            'post',
            'story',
            'chat',
            'group_chat'
        )),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_media_owner_created
ON media_objects(owner_id, created_at);

CREATE INDEX IF NOT EXISTS idx_media_expires
ON media_objects(expires_at);

CREATE INDEX IF NOT EXISTS idx_media_type
ON media_objects(media_type);
