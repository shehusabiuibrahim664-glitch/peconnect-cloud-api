SELECT
  name,
  sql
FROM sqlite_master
WHERE type = 'table'
AND name IN (
  'posts',
  'post_media',
  'post_likes',
  'post_comments',
  'stories',
  'story_views'
)
ORDER BY name;
