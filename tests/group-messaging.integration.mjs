import assert from "node:assert/strict";

const BASE = process.env.TEST_BASE_URL || "http://127.0.0.1:8787";
const PASSWORD = "PECONNECT-Test-2026";

async function api(path, { token, method = "GET", body } = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {})
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(`Invalid JSON response from ${path}`);
  }

  return { status: response.status, data };
}

async function register(phone, name) {
  const result = await api("/api/auth/register", {
    method: "POST",
    body: { name, phone, password: PASSWORD }
  });

  assert.equal(result.status, 201, JSON.stringify(result.data));
  assert.equal(result.data.success, true);
  assert.ok(result.data.token);
  assert.ok(result.data.user?.id);

  return {
    id: result.data.user.id,
    token: result.data.token
  };
}

async function run() {
  console.log("1. Checking Worker health...");
  const health = await api("/health");
  assert.equal(health.status, 200);
  console.log("PASS: Worker health");

  console.log("2. Registering isolated test users...");
  const suffix = `${Date.now()}`.slice(-8);
  const admin = await register(`234${suffix}01`, "PECONNECT Test Admin");
  const member = await register(`234${suffix}02`, "PECONNECT Test Member");
  const outsider = await register(`234${suffix}03`, "PECONNECT Test Outsider");
  console.log("PASS: Registration and JWT authentication");

  console.log("3. Creating a group...");
  const created = await api("/api/chats/groups", {
    token: admin.token,
    method: "POST",
    body: {
      name: "Integration Test Group",
      description: "Temporary automated test group"
    }
  });

  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.success, true);

  const groupId = created.data.group?.id;
  assert.match(groupId || "", /^[a-f0-9]{24}$/);
  console.log("PASS: Group creation");

  console.log("4. Adding a member...");
  const added = await api(`/api/chats/groups/${groupId}/members`, {
    token: admin.token,
    method: "POST",
    body: { userIds: [member.id] }
  });

  assert.equal(added.status, 200, JSON.stringify(added.data));
  assert.equal(added.data.success, true);
  assert.equal(added.data.addedCount, 1);
  console.log("PASS: Add group member");

  console.log("5. Checking group membership...");
  const details = await api(`/api/chats/groups/${groupId}`, {
    token: member.token
  });

  assert.equal(details.status, 200);
  assert.equal(details.data.members.length, 2);
  console.log("PASS: Member can view group");

  console.log("6. Sending two messages...");
  const first = await api(`/api/chats/groups/${groupId}/messages`, {
    token: admin.token,
    method: "POST",
    body: { body: "First integration test message" }
  });

  assert.equal(first.status, 201, JSON.stringify(first.data));
  assert.equal(first.data.success, true);

  // Ensure distinct created_at values for deterministic ordering.
  await new Promise(resolve => setTimeout(resolve, 1100));

  const second = await api(`/api/chats/groups/${groupId}/messages`, {
    token: admin.token,
    method: "POST",
    body: { body: "Second integration test message" }
  });

  assert.equal(second.status, 201, JSON.stringify(second.data));
  assert.equal(second.data.success, true);

  const firstId = first.data.message.id;
  const secondId = second.data.message.id;
  console.log("PASS: Sending group messages");

  console.log("7. Checking unread count...");
  let groups = await api("/api/chats/groups", { token: member.token });
  assert.equal(groups.status, 200);

  let group = groups.data.groups.find(item => item.id === groupId);
  assert.ok(group);
  assert.equal(group.unreadCount, 2);
  console.log("PASS: Unread count is 2");

  console.log("8. Reading latest messages...");
  const read = await api(`/api/chats/groups/${groupId}/messages`, {
    token: member.token
  });

  assert.equal(read.status, 200);
  assert.equal(read.data.success, true);
  assert.equal(read.data.messages.length, 2);
  assert.equal(read.data.messages.at(-1).id, secondId);
  console.log("PASS: Messages retrieved and read marker updated");

  console.log("9. Checking unread count after reading...");
  groups = await api("/api/chats/groups", { token: member.token });
  group = groups.data.groups.find(item => item.id === groupId);
  assert.equal(group.unreadCount, 0);
  console.log("PASS: Unread count is 0");

  console.log("10. Checking older-message pagination...");
  const older = await api(
    `/api/chats/groups/${groupId}/messages?before=${secondId}&limit=1`,
    { token: member.token }
  );

  assert.equal(older.status, 200);
  assert.equal(older.data.messages.length, 1);
  assert.equal(older.data.messages[0].id, firstId);

  groups = await api("/api/chats/groups", { token: member.token });
  group = groups.data.groups.find(item => item.id === groupId);
  assert.equal(group.unreadCount, 0);
  console.log("PASS: Pagination does not move read marker backwards");

  console.log("11. Checking non-member access...");
  const denied = await api(`/api/chats/groups/${groupId}/messages`, {
    token: outsider.token
  });

  assert.equal(denied.status, 404);
  console.log("PASS: Non-member cannot read group messages");

  console.log("\nALL GROUP MESSAGING INTEGRATION TESTS PASSED");
}

run().catch(error => {
  console.error("\nGROUP MESSAGING TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
