function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "private, no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS"
    }
  });
}

function createId() {
  return Array.from(
    crypto.getRandomValues(new Uint8Array(12)),
    b => b.toString(16).padStart(2, "0")
  ).join("");
}

async function readBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

function validId(id) {
  return /^[a-f0-9]{24}$/i.test(id);
}

function getLimit(value, fallback = 20) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) return fallback;
  return Math.min(number, 50);
}

async function canViewPost(env, postId, userId) {
  return await env.DB.prepare(`
    SELECT id
    FROM posts
    WHERE id = ?
      AND deleted_at IS NULL
      AND (visibility = 'public' OR user_id = ?)
  `).bind(postId, userId).first();
}

async function canViewStory(env, storyId, userId) {
  return await env.DB.prepare(`
    SELECT id
    FROM stories
    WHERE id = ?
      AND deleted_at IS NULL
      AND expires_at > CURRENT_TIMESTAMP
      AND (visibility = 'public' OR user_id = ?)
  `).bind(storyId, userId).first();
}

async function formatPost(env, post, viewerId) {
  const [mediaResult, likesResult, commentsResult, likedResult] =
    await Promise.all([
      env.DB.prepare(`
        SELECT media_id
        FROM post_media
        WHERE post_id = ?
        ORDER BY position ASC
      `).bind(post.id).all(),

      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM post_likes
        WHERE post_id = ?
      `).bind(post.id).first(),

      env.DB.prepare(`
        SELECT COUNT(*) AS total
        FROM post_comments
        WHERE post_id = ?
          AND deleted_at IS NULL
      `).bind(post.id).first(),

      env.DB.prepare(`
        SELECT post_id
        FROM post_likes
        WHERE post_id = ? AND user_id = ?
      `).bind(post.id, viewerId).first()
    ]);

  return {
    id: post.id,
    user: {
      id: post.user_id,
      name: post.user_name
    },
    body: post.body,
    feeling: post.feeling,
    visibility: post.visibility,
    mediaIds: (mediaResult.results || []).map(row => row.media_id),
    likesCount: likesResult?.total || 0,
    commentsCount: commentsResult?.total || 0,
    likedByMe: Boolean(likedResult),
    createdAt: post.created_at,
    updatedAt: post.updated_at
  };
}

async function listPosts(request, env, user) {
  const url = new URL(request.url);
  const limit = getLimit(url.searchParams.get("limit"), 20);
  const before = url.searchParams.get("before");

  let result;

  if (before && validId(before)) {
    result = await env.DB.prepare(`
      SELECT p.*, u.name AS user_name
      FROM posts p
      JOIN users u ON u.id = p.user_id
      WHERE p.deleted_at IS NULL
        AND (p.visibility = 'public' OR p.user_id = ?)
        AND (p.created_at, p.id) < (
          SELECT created_at, id FROM posts WHERE id = ?
        )
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT ?
    `).bind(user.id, before, limit).all();
  } else {
    result = await env.DB.prepare(`
      SELECT p.*, u.name AS user_name
      FROM posts p
      JOIN users u ON u.id = p.user_id
      WHERE p.deleted_at IS NULL
        AND (p.visibility = 'public' OR p.user_id = ?)
      ORDER BY p.created_at DESC, p.id DESC
      LIMIT ?
    `).bind(user.id, limit).all();
  }

  const posts = [];
  for (const post of result.results || []) {
    posts.push(await formatPost(env, post, user.id));
  }

  return json({
    success: true,
    posts,
    nextBefore: posts.length ? posts[posts.length - 1].id : null
  });
}

async function createPost(request, env, user) {
  const body = await readBody(request);
  if (!body || typeof body !== "object") {
    return json({ success: false, message: "Invalid request body." }, 400);
  }

  const content = typeof body.body === "string" ? body.body.trim() : "";
  const feeling = typeof body.feeling === "string" ? body.feeling.trim() : "";
  const visibility = body.visibility || "public";
  const mediaIds = body.mediaIds === undefined ? [] : body.mediaIds;

  if (content.length > 5000 || feeling.length > 60) {
    return json({ success: false, message: "Post content is too long." }, 400);
  }

  if (!["public", "private"].includes(visibility)) {
    return json({ success: false, message: "Invalid visibility." }, 400);
  }

  if (!Array.isArray(mediaIds) || mediaIds.length > 10) {
    return json({ success: false, message: "Invalid media list." }, 400);
  }

  if (!content && mediaIds.length === 0) {
    return json({ success: false, message: "Post cannot be empty." }, 400);
  }

  if (mediaIds.some(id => typeof id !== "string" || !validId(id)) ||
      new Set(mediaIds).size !== mediaIds.length) {
    return json({ success: false, message: "Invalid media ID." }, 400);
  }

  if (mediaIds.length) {
    const placeholders = mediaIds.map(() => "?").join(",");
    const media = await env.DB.prepare(`
      SELECT id
      FROM media_objects
      WHERE owner_id = ?
        AND purpose = 'post'
        AND id IN (${placeholders})
    `).bind(user.id, ...mediaIds).all();

    if ((media.results || []).length !== mediaIds.length) {
      return json({
        success: false,
        message: "One or more media files are invalid or not owned by you."
      }, 400);
    }
  }

  const id = createId();

  const statements = [
    env.DB.prepare(`
      INSERT INTO posts (id, user_id, body, feeling, visibility)
      VALUES (?, ?, ?, ?, ?)
    `).bind(id, user.id, content, feeling, visibility)
  ];

  for (let i = 0; i < mediaIds.length; i++) {
    statements.push(
      env.DB.prepare(`
        INSERT INTO post_media (id, post_id, media_id, position)
        VALUES (?, ?, ?, ?)
      `).bind(createId(), id, mediaIds[i], i)
    );
  }

  await env.DB.batch(statements);

  const post = await env.DB.prepare(`
    SELECT p.*, u.name AS user_name
    FROM posts p
    JOIN users u ON u.id = p.user_id
    WHERE p.id = ?
  `).bind(id).first();

  return json({
    success: true,
    post: await formatPost(env, post, user.id)
  }, 201);
}

async function getPost(env, postId, user) {
  if (!validId(postId)) {
    return json({ success: false, message: "Invalid post ID." }, 400);
  }

  const post = await env.DB.prepare(`
    SELECT p.*, u.name AS user_name
    FROM posts p
    JOIN users u ON u.id = p.user_id
    WHERE p.id = ?
      AND p.deleted_at IS NULL
      AND (p.visibility = 'public' OR p.user_id = ?)
  `).bind(postId, user.id).first();

  if (!post) {
    return json({ success: false, message: "Post not found." }, 404);
  }

  return json({
    success: true,
    post: await formatPost(env, post, user.id)
  });
}

async function likePost(env, postId, user, unlike = false) {
  if (!validId(postId)) {
    return json({ success: false, message: "Invalid post ID." }, 400);
  }

  if (!await canViewPost(env, postId, user.id)) {
    return json({ success: false, message: "Post not found." }, 404);
  }

  if (unlike) {
    await env.DB.prepare(`
      DELETE FROM post_likes
      WHERE post_id = ? AND user_id = ?
    `).bind(postId, user.id).run();
  } else {
    await env.DB.prepare(`
      INSERT OR IGNORE INTO post_likes (post_id, user_id)
      VALUES (?, ?)
    `).bind(postId, user.id).run();
  }

  const count = await env.DB.prepare(`
    SELECT COUNT(*) AS total
    FROM post_likes WHERE post_id = ?
  `).bind(postId).first();

  return json({
    success: true,
    liked: !unlike,
    likesCount: count?.total || 0
  });
}

async function listComments(env, postId, user) {
  if (!validId(postId)) {
    return json({ success: false, message: "Invalid post ID." }, 400);
  }

  if (!await canViewPost(env, postId, user.id)) {
    return json({ success: false, message: "Post not found." }, 404);
  }

  const result = await env.DB.prepare(`
    SELECT c.id, c.user_id, u.name AS user_name, c.body, c.created_at
    FROM post_comments c
    JOIN users u ON u.id = c.user_id
    WHERE c.post_id = ? AND c.deleted_at IS NULL
    ORDER BY c.created_at ASC
    LIMIT 100
  `).bind(postId).all();

  return json({
    success: true,
    comments: (result.results || []).map(row => ({
      id: row.id,
      user: { id: row.user_id, name: row.user_name },
      body: row.body,
      createdAt: row.created_at
    }))
  });
}

async function createComment(request, env, postId, user) {
  if (!validId(postId)) {
    return json({ success: false, message: "Invalid post ID." }, 400);
  }

  if (!await canViewPost(env, postId, user.id)) {
    return json({ success: false, message: "Post not found." }, 404);
  }

  const body = await readBody(request);
  const content = typeof body?.body === "string" ? body.body.trim() : "";

  if (!content || content.length > 2000) {
    return json({
      success: false,
      message: "Comment must contain 1–2000 characters."
    }, 400);
  }

  const id = createId();

  await env.DB.prepare(`
    INSERT INTO post_comments (id, post_id, user_id, body)
    VALUES (?, ?, ?, ?)
  `).bind(id, postId, user.id, content).run();

  return json({
    success: true,
    comment: {
      id,
      user: { id: user.id, name: user.name },
      body: content
    }
  }, 201);
}

async function listStories(env, user) {
  const result = await env.DB.prepare(`
    SELECT s.*, u.name AS user_name,
      (
        SELECT COUNT(*)
        FROM story_views sv
        WHERE sv.story_id = s.id
      ) AS views_count
    FROM stories s
    JOIN users u ON u.id = s.user_id
    WHERE s.deleted_at IS NULL
      AND s.expires_at > CURRENT_TIMESTAMP
      AND (s.visibility = 'public' OR s.user_id = ?)
    ORDER BY s.created_at DESC
    LIMIT 100
  `).bind(user.id).all();

  const stories = (result.results || []).map(row => ({
    id: row.id,
    user: { id: row.user_id, name: row.user_name },
    mediaId: row.media_id,
    body: row.body,
    feeling: row.feeling,
    visibility: row.visibility,
    viewsCount: row.views_count || 0,
    createdAt: row.created_at,
    expiresAt: row.expires_at
  }));

  return json({ success: true, stories });
}

async function createStory(request, env, user) {
  const body = await readBody(request);
  if (!body || typeof body !== "object") {
    return json({ success: false, message: "Invalid request body." }, 400);
  }

  const content = typeof body.body === "string" ? body.body.trim() : "";
  const feeling = typeof body.feeling === "string" ? body.feeling.trim() : "";
  const visibility = body.visibility || "public";
  const mediaId = body.mediaId || null;

  if (content.length > 2000 || feeling.length > 60) {
    return json({ success: false, message: "Story content is too long." }, 400);
  }

  if (!["public", "private"].includes(visibility)) {
    return json({ success: false, message: "Invalid visibility." }, 400);
  }

  if (!content && !mediaId) {
    return json({ success: false, message: "Story cannot be empty." }, 400);
  }

  if (mediaId !== null && (typeof mediaId !== "string" || !validId(mediaId))) {
    return json({ success: false, message: "Invalid media ID." }, 400);
  }

  if (mediaId) {
    const media = await env.DB.prepare(`
      SELECT id FROM media_objects
      WHERE id = ? AND owner_id = ? AND purpose = 'story'
    `).bind(mediaId, user.id).first();

    if (!media) {
      return json({ success: false, message: "Invalid story media." }, 400);
    }
  }

  const id = createId();

  await env.DB.prepare(`
    INSERT INTO stories (id, user_id, media_id, body, feeling, visibility, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now', '+24 hours'))
  `).bind(id, user.id, mediaId, content, feeling, visibility).run();

  const story = await env.DB.prepare(`
    SELECT s.*, u.name AS user_name
    FROM stories s
    JOIN users u ON u.id = s.user_id
    WHERE s.id = ?
  `).bind(id).first();

  return json({
    success: true,
    story: {
      id: story.id,
      user: { id: story.user_id, name: story.user_name },
      mediaId: story.media_id,
      body: story.body,
      feeling: story.feeling,
      visibility: story.visibility,
      createdAt: story.created_at,
      expiresAt: story.expires_at
    }
  }, 201);
}

async function viewStory(env, storyId, user) {
  if (!validId(storyId)) {
    return json({ success: false, message: "Invalid story ID." }, 400);
  }

  if (!await canViewStory(env, storyId, user.id)) {
    return json({ success: false, message: "Story not found." }, 404);
  }

  await env.DB.prepare(`
    INSERT OR IGNORE INTO story_views (story_id, viewer_id)
    VALUES (?, ?)
  `).bind(storyId, user.id).run();

  const count = await env.DB.prepare(`
    SELECT COUNT(*) AS total
    FROM story_views WHERE story_id = ?
  `).bind(storyId).first();

  return json({
    success: true,
    viewsCount: count?.total || 0
  });
}

export async function handleSocialRequest(request, env, currentUser) {
  const path = new URL(request.url).pathname;
  const method = request.method.toUpperCase();

  const isPostsRoute =
    path === "/api/posts" || path.startsWith("/api/posts/");
  const isStoriesRoute =
    path === "/api/stories" || path.startsWith("/api/stories/");

  if (!isPostsRoute && !isStoriesRoute) {
    return null;
  }

  if (!currentUser) {
    return json({ success: false, message: "Authentication required." }, 401);
  }

  if (path === "/api/posts" && method === "GET") {
    return listPosts(request, env, currentUser);
  }

  if (path === "/api/posts" && method === "POST") {
    return createPost(request, env, currentUser);
  }

  let match = path.match(/^\/api\/posts\/([a-f0-9]{24})$/i);
  if (match && method === "GET") {
    return getPost(env, match[1], currentUser);
  }

  match = path.match(/^\/api\/posts\/([a-f0-9]{24})\/like$/i);
  if (match && method === "POST") {
    return likePost(env, match[1], currentUser, false);
  }
  if (match && method === "DELETE") {
    return likePost(env, match[1], currentUser, true);
  }

  match = path.match(/^\/api\/posts\/([a-f0-9]{24})\/comments$/i);
  if (match && method === "GET") {
    return listComments(env, match[1], currentUser);
  }
  if (match && method === "POST") {
    return createComment(request, env, match[1], currentUser);
  }

  if (path === "/api/stories" && method === "GET") {
    return listStories(env, currentUser);
  }

  if (path === "/api/stories" && method === "POST") {
    return createStory(request, env, currentUser);
  }

  match = path.match(/^\/api\/stories\/([a-f0-9]{24})\/view$/i);
  if (match && method === "POST") {
    return viewStory(env, match[1], currentUser);
  }

  return json({ success: false, message: "Social route not found." }, 404);
}
