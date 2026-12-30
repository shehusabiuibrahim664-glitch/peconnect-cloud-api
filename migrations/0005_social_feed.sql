-- PECONNECT Social Feed
-- Additive migration: preserve all existing data and tables.

CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    feeling TEXT NOT NULL DEFAULT '',
    visibility TEXT NOT NULL DEFAULT 'public'
        CHECK (visibility IN ('public', 'private')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT,
    CHECK (length(body) <= 5000),
    CHECK (length(feeling) <= 60)
);

CREATE TABLE IF NOT EXISTS post_media (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL,
    media_id TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(post_id, media_id)
);

CREATE TABLE IF NOT EXISTS post_likes (
    post_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS post_comments (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    body TEXT NOT NULL CHECK (length(trim(body)) BETWEEN 1 AND 2000),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS stories (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    media_id TEXT,
    body TEXT NOT NULL DEFAULT '',
    feeling TEXT NOT NULL DEFAULT '',
    visibility TEXT NOT NULL DEFAULT 'public'
        CHECK (visibility IN ('public', 'private')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TEXT NOT NULL,
    deleted_at TEXT,
    CHECK (length(body) <= 2000)
);

CREATE TABLE IF NOT EXISTS story_views (
    story_id TEXT NOT NULL,
    viewer_id TEXT NOT NULL,
    viewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (story_id, viewer_id)
);

CREATE INDEX IF NOT EXISTS idx_posts_feed
ON posts(created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_posts_user
ON posts(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_post_media_post
ON post_media(post_id, position);

CREATE INDEX IF NOT EXISTS idx_post_comments_post
ON post_comments(post_id, created_at);

CREATE INDEX IF NOT EXISTS idx_stories_active
ON stories(expires_at, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_stories_user
ON stories(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_story_views_story
ON story_views(story_id, viewed_at DESC);
