const BASE_URL = process.env.API_BASE_URL || "http://127.0.0.1:8787";

function assert(condition, message) {
  if (!condition) {
    throw new Error(`FAILED: ${message}`);
  }
}

async function request(path, options = {}, token = null) {
  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers,
  });

  const text = await response.text();
  let data = {};

  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Invalid JSON from ${path}: ${text}`);
  }

  return { status: response.status, data };
}

async function registerUser(name, suffix) {
  const phone = `234${Date.now().toString().slice(-8)}${suffix}`;

  const result = await request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      name,
      phone,
      password: "PECONNECT-Test-2026",
    }),
  });

  assert(
    result.status === 201 && result.data.success && result.data.token,
    `${name} registration failed: ${JSON.stringify(result.data)}`
  );

  return {
    name,
    token: result.data.token,
    user: result.data.user,
  };
}

async function run() {
  console.log("===== PECONNECT SOCIAL API TESTS =====");

  const health = await request("/health");
  assert(health.status === 200, "Worker health check");
  console.log("PASS: Worker health");

  const alice = await registerUser("Social Test Alice", "01");
  const bob = await registerUser("Social Test Bob", "02");
  console.log("PASS: Test users registered");

  const publicPost = await request(
    "/api/posts",
    {
      method: "POST",
      body: JSON.stringify({
        body: "PECONNECT public social test post",
        feeling: "Happy",
        visibility: "public",
      }),
    },
    alice.token
  );

  assert(
    publicPost.status === 201 && publicPost.data.success,
    "Create public post"
  );

  const publicPostId = publicPost.data.post?.id;
  assert(publicPostId, "Public post ID returned");
  console.log("PASS: Public post created");

  const aliceFeed = await request("/api/posts", {}, alice.token);
  assert(
    aliceFeed.status === 200 &&
      aliceFeed.data.posts?.some((post) => post.id === publicPostId),
    "Creator can see own public post"
  );
  console.log("PASS: Creator sees own post");

  const bobFeed = await request("/api/posts", {}, bob.token);
  assert(
    bobFeed.status === 200 &&
      bobFeed.data.posts?.some((post) => post.id === publicPostId),
    "Another user can see public post"
  );
  console.log("PASS: Public post visible to another user");

  const privatePost = await request(
    "/api/posts",
    {
      method: "POST",
      body: JSON.stringify({
        body: "PECONNECT private social test post",
        visibility: "private",
      }),
    },
    alice.token
  );

  assert(
    privatePost.status === 201 && privatePost.data.success,
    "Create private post"
  );

  const privatePostId = privatePost.data.post?.id;
  assert(privatePostId, "Private post ID returned");

  const alicePrivateFeed = await request("/api/posts", {}, alice.token);
  assert(
    alicePrivateFeed.data.posts?.some((post) => post.id === privatePostId),
    "Creator can see own private post"
  );

  const bobPrivateFeed = await request("/api/posts", {}, bob.token);
  assert(
    !bobPrivateFeed.data.posts?.some((post) => post.id === privatePostId),
    "Other user cannot see private post in feed"
  );

  const privatePostDirect = await request(
    `/api/posts/${privatePostId}`,
    {},
    bob.token
  );
  assert(
    privatePostDirect.status === 404,
    "Other user cannot open private post"
  );
  console.log("PASS: Private post visibility");

  const like = await request(
    `/api/posts/${publicPostId}/like`,
    { method: "POST" },
    bob.token
  );
  assert(like.status >= 200 && like.status < 300, "Like public post");

  await request(
    `/api/posts/${publicPostId}/like`,
    { method: "POST" },
    bob.token
  );

  const likedPost = await request(
    `/api/posts/${publicPostId}`,
    {},
    bob.token
  );

  assert(
    likedPost.status === 200 &&
      likedPost.data.post?.likedByMe === true &&
      likedPost.data.post?.likesCount === 1,
    "Like is recorded once and visible to liker"
  );
  console.log("PASS: Like and duplicate-like protection");

  const comment = await request(
    `/api/posts/${publicPostId}/comments`,
    {
      method: "POST",
      body: JSON.stringify({
        body: "PECONNECT social test comment",
      }),
    },
    bob.token
  );

  assert(
    comment.status === 201 && comment.data.success,
    "Create post comment"
  );

  const comments = await request(
    `/api/posts/${publicPostId}/comments`,
    {},
    alice.token
  );

  assert(
    comments.status === 200 &&
      comments.data.comments?.some(
        (item) => item.body === "PECONNECT social test comment"
      ),
    "Post owner can read comment"
  );
  console.log("PASS: Post comments");

  const unlike = await request(
    `/api/posts/${publicPostId}/like`,
    { method: "DELETE" },
    bob.token
  );
  assert(unlike.status >= 200 && unlike.status < 300, "Unlike post");

  const unlikedPost = await request(
    `/api/posts/${publicPostId}`,
    {},
    bob.token
  );

  assert(
    unlikedPost.data.post?.likedByMe === false &&
      unlikedPost.data.post?.likesCount === 0,
    "Unlike removes user's like"
  );
  console.log("PASS: Unlike");

  const publicStory = await request(
    "/api/stories",
    {
      method: "POST",
      body: JSON.stringify({
        body: "PECONNECT public story test",
        feeling: "Happy",
        visibility: "public",
      }),
    },
    alice.token
  );

  assert(
    publicStory.status === 201 && publicStory.data.success,
    "Create public story"
  );

  const publicStoryId = publicStory.data.story?.id;
  const expiresAt = publicStory.data.story?.expiresAt;

  assert(publicStoryId && expiresAt, "Story ID and expiry returned");

  const expiryText = String(expiresAt);
  const expiryDate = new Date(
    expiryText.includes("T")
      ? expiryText
      : `${expiryText.replace(" ", "T")}Z`
  );

  assert(!Number.isNaN(expiryDate.getTime()), "Story expiry is a valid date");

  const expiryHours = (expiryDate.getTime() - Date.now()) / 3600000;
  assert(
    expiryHours > 23.9 && expiryHours < 24.1,
    `Story expiry should be approximately 24 hours; got ${expiryHours}`
  );
  console.log("PASS: Story created with 24-hour expiry");

  const aliceStories = await request("/api/stories", {}, alice.token);
  assert(
    aliceStories.status === 200 &&
      aliceStories.data.stories?.some(
        (story) => story.id === publicStoryId
      ),
    "Creator can see own story"
  );

  const bobStories = await request("/api/stories", {}, bob.token);
  assert(
    bobStories.status === 200 &&
      bobStories.data.stories?.some(
        (story) => story.id === publicStoryId
      ),
    "Another user can see public story"
  );
  console.log("PASS: Public story visibility");

  const privateStory = await request(
    "/api/stories",
    {
      method: "POST",
      body: JSON.stringify({
        body: "PECONNECT private story test",
        visibility: "private",
      }),
    },
    alice.token
  );

  assert(
    privateStory.status === 201 && privateStory.data.success,
    "Create private story"
  );

  const privateStoryId = privateStory.data.story?.id;
  assert(privateStoryId, "Private story ID returned");

  const alicePrivateStories = await request(
    "/api/stories",
    {},
    alice.token
  );
  assert(
    alicePrivateStories.data.stories?.some(
      (story) => story.id === privateStoryId
    ),
    "Creator can see own private story"
  );

  const bobPrivateStories = await request(
    "/api/stories",
    {},
    bob.token
  );
  assert(
    !bobPrivateStories.data.stories?.some(
      (story) => story.id === privateStoryId
    ),
    "Other user cannot see private story"
  );
  console.log("PASS: Private story visibility");

  const view = await request(
    `/api/stories/${publicStoryId}/view`,
    { method: "POST" },
    bob.token
  );
  assert(view.status === 200 && view.data.success, "View public story");

  const repeatedView = await request(
    `/api/stories/${publicStoryId}/view`,
    { method: "POST" },
    bob.token
  );
  assert(
    repeatedView.status === 200 &&
      repeatedView.data.viewsCount === 1,
    "Repeated story view is counted once"
  );
  console.log("PASS: Story views and duplicate-view protection");

  const unauthorizedPosts = await request("/api/posts");
  assert(
    unauthorizedPosts.status === 401,
    "Posts endpoint requires authentication"
  );

  const unauthorizedStories = await request("/api/stories");
  assert(
    unauthorizedStories.status === 401,
    "Stories endpoint requires authentication"
  );
  console.log("PASS: Authentication protection");

  console.log("===== ALL SOCIAL API TESTS PASSED =====");
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
