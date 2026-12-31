import { SignalingRoom } from "./signaling.js";
export { SignalingRoom };
import bcrypt from "bcryptjs";
import { handleSocialRequest } from "./social.js";

const json = (data, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS"
    }
  });

function base64url(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function encodeText(value) {
  return base64url(new TextEncoder().encode(value));
}

async function signToken(userId, secret) {
  const header = encodeText(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = encodeText(JSON.stringify({
    sub: userId,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 7 * 24 * 60 * 60
  }));

  const data = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(data)
  );

  return `${data}.${base64url(signature)}`;
}

async function verifyToken(token, secret) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );

    const signature = Uint8Array.from(
      atob(parts[2].replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - parts[2].length % 4) % 4)),
      c => c.charCodeAt(0)
    );

    const valid = await crypto.subtle.verify(
      "HMAC", key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );

    if (!valid) return null;

    const payload = JSON.parse(
      atob(parts[1].replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - parts[1].length % 4) % 4))
    );

    if (!payload.sub || payload.exp <= Math.floor(Date.now() / 1000)) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

function createObjectId() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function normalizePhone(phone) {
  let value = String(phone || "").replace(/\D/g, "");

  if (value.startsWith("0") && value.length === 11) {
    value = "234" + value.slice(1);
  }

  return value;
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    phone: user.phone,
    role: user.role,
    isActive: Boolean(user.is_active),
    subscription: {
      status: user.subscription_status,
      expiresAt: user.subscription_expires_at,
      autoRenew: Boolean(user.auto_renew)
    },
    walletBalanceKobo: user.wallet_balance_kobo,
    createdAt: user.created_at
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname === "/api/wallet" ? "/api/wallet/" : url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS"
        }
      });
    }

    if (!env.DB) return json({ success: false, error: "Database unavailable." }, 500);

    try {
      if (path === "/health" && request.method === "GET") {
        return json({ success: true, service: "PECONNECT API" });
      }


      // PECONNECT PAYSTACK WEBHOOK
      if (path === "/api/paystack/webhook" && request.method === "POST") {
        if (!env.PAYSTACK_SECRET_KEY) {
          return json({ success: false, error: "Payment service is not configured." }, 503);
        }

        const signature = request.headers.get("x-paystack-signature") || "";

        if (!/^[a-f0-9]{128}$/i.test(signature)) {
          return json({ success: false, error: "Invalid Paystack signature." }, 401);
        }

        const rawBody = await request.arrayBuffer();

        if (rawBody.byteLength > 1024 * 1024) {
          return json({ success: false, error: "Webhook payload too large." }, 413);
        }

        const signingKey = await crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(env.PAYSTACK_SECRET_KEY),
          { name: "HMAC", hash: "SHA-512" },
          false,
          ["verify"]
        );

        const signatureBytes = Uint8Array.from(
          signature.match(/.{2}/g),
          byte => Number.parseInt(byte, 16)
        );

        const validSignature = await crypto.subtle.verify(
          "HMAC",
          signingKey,
          signatureBytes,
          rawBody
        );

        if (!validSignature) {
          return json({ success: false, error: "Invalid Paystack signature." }, 401);
        }

        let event;

        try {
          event = JSON.parse(new TextDecoder().decode(rawBody));
        } catch {
          return json({ success: false, error: "Invalid webhook payload." }, 400);
        }

        if (event.event !== "charge.success") {
          return json({ success: true, message: "Event ignored." });
        }

        const reference = String(event.data?.reference || "").trim();

        if (!reference || reference.length > 100 ||
            !/^[A-Za-z0-9.=-]+$/.test(reference)) {
          return json({ success: false, error: "Invalid transaction reference." }, 400);
        }

        const transaction = await env.DB.prepare(`
          SELECT id, user_id, type, status, amount_kobo, currency,
                 reference, paystack_reference
          FROM wallet_transactions
          WHERE reference = ? AND type = 'funding'
        `).bind(reference).first();

        if (!transaction) {
          return json({ success: true, message: "Unknown transaction ignored." });
        }

        if (transaction.status === "successful") {
          return json({
            success: true,
            credited: false,
            alreadyCredited: true
          });
        }

        if (transaction.status !== "pending") {
          return json({ success: true, message: "Non-pending transaction ignored." });
        }

        let verification;

        try {
          const response = await fetch(
            `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
            {
              headers: {
                "Authorization": `Bearer ${env.PAYSTACK_SECRET_KEY}`,
                "Content-Type": "application/json"
              }
            }
          );

          verification = await response.json();

          if (!response.ok || !verification.status || !verification.data) {
            console.error("Paystack webhook verification unavailable.");
            return json({ success: false, error: "Unable to verify payment." }, 502);
          }
        } catch (error) {
          console.error("Paystack webhook verification error:", error);
          return json({ success: false, error: "Unable to verify payment." }, 502);
        }

        const payment = verification.data;

        if (payment.status !== "success") {
          return json({ success: true, message: "Payment not successful; ignored." });
        }

        if (
          payment.reference !== reference ||
          (transaction.paystack_reference &&
           payment.reference !== transaction.paystack_reference) ||
          Number(payment.amount) !== Number(transaction.amount_kobo) ||
          payment.currency !== "NGN" ||
          String(payment.metadata?.userId || "") !== transaction.user_id ||
          payment.metadata?.purpose !== "PECONNECT wallet funding"
        ) {
          console.error("Paystack webhook transaction details mismatch.");
          return json({ success: false, error: "Payment details mismatch." }, 409);
        }

        const results = await env.DB.batch([
          env.DB.prepare(`
            UPDATE users
            SET wallet_balance_kobo = wallet_balance_kobo + ?,
                updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
            AND EXISTS (
              SELECT 1 FROM wallet_transactions
              WHERE id = ? AND status = 'pending'
            )
          `).bind(
            transaction.amount_kobo,
            transaction.user_id,
            transaction.id
          ),

          env.DB.prepare(`
            UPDATE wallet_transactions
            SET status = 'successful',
                verified_at = CURRENT_TIMESTAMP,
                completed_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'pending'
          `).bind(transaction.id)
        ]);

        const credited = Number(results[0]?.meta?.changes || 0) === 1;

        return json({
          success: true,
          credited,
          alreadyCredited: !credited
        });
      }

      if (!env.JWT_SECRET) return json({ success: false, error: "JWT secret not configured." }, 500);

      // PECONNECT WEBSOCKET SIGNALING
      if (path === "/" && request.headers.get("Upgrade") === "websocket") {
        const token = url.searchParams.get("token");

        if (!token) {
          return json({ success: false, message: "Authentication required." }, 401);
        }

        const payload = await verifyToken(token, env.JWT_SECRET);

        if (!payload) {
          return json({ success: false, message: "Invalid or expired token." }, 401);
        }

        const user = await env.DB.prepare(
          "SELECT id, is_active, is_super_admin, subscription_status, subscription_expires_at FROM users WHERE id = ?"
        ).bind(payload.sub).first();

        if (!user || !user.is_active) {
          return json({ success: false, message: "Account unavailable." }, 403);
        }

        const subscriptionValid =
          user.subscription_status === "active" &&
          user.subscription_expires_at &&
          Date.parse(user.subscription_expires_at) > Date.now();

        const canInitiateCalls =
          Number(user.is_super_admin) === 1 || Boolean(subscriptionValid);

        const id = env.SIGNALING.idFromName("peconnect-global-signaling");
        const stub = env.SIGNALING.get(id);

        const headers = new Headers(request.headers);
        headers.set("X-PECONNECT-USER-ID", user.id);
        headers.set(
          "X-PECONNECT-CAN-INITIATE-CALL",
          canInitiateCalls ? "true" : "false"
        );

        return stub.fetch(new Request(request, { headers }));
      }


      // PECONNECT CLOUDFLARE TURN CREDENTIALS
      if (path === "/api/turn/credentials" && request.method === "GET") {
        const authorization = request.headers.get("Authorization") || "";
        const match = authorization.match(/^Bearer\s+(.+)$/i);

        if (!match) {
          return json({ success: false, error: "Authentication required." }, 401);
        }

        const payload = await verifyToken(match[1], env.JWT_SECRET);

        if (!payload) {
          return json({ success: false, error: "Invalid or expired token." }, 401);
        }

        const user = await env.DB.prepare(
          "SELECT id FROM users WHERE id = ? AND is_active = 1"
        ).bind(payload.sub).first();

        if (!user) {
          return json({ success: false, error: "Account unavailable." }, 403);
        }

        if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) {
          return json({ success: false, error: "Calling service is not configured." }, 503);
        }

        try {
          const turnResponse = await fetch(
            `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
            {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${env.TURN_KEY_API_TOKEN}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({ ttl: 86400 })
            }
          );

          if (!turnResponse.ok) {
            return json({ success: false, error: "Unable to prepare calling credentials." }, 502);
          }

          const turnData = await turnResponse.json();

          if (!Array.isArray(turnData.iceServers) || turnData.iceServers.length === 0) {
            return json({ success: false, error: "Calling servers are unavailable." }, 502);
          }

          return new Response(JSON.stringify({
            success: true,
            expiresAt: Math.floor(Date.now() / 1000) + 86400,
            iceServers: turnData.iceServers
          }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
              "Access-Control-Allow-Origin": "*"
            }
          });
        } catch {
          return json({ success: false, error: "Unable to prepare calling credentials." }, 502);
        }
      }

      if (path === "/api/auth/register" && request.method === "POST") {
        const body = await request.json();
        const name = String(body.name || "").trim();
        const phone = normalizePhone(body.phone);
        const password = String(body.password || "");

        if (name.length < 2 || name.length > 80) {
          return json({ success: false, error: "Name must be 2 to 80 characters." }, 400);
        }

        if (!/^\d{10,15}$/.test(phone)) {
          return json({ success: false, error: "Invalid phone number." }, 400);
        }

        if (password.length < 8 || password.length > 72) {
          return json({ success: false, error: "Password must be 8 to 72 characters." }, 400);
        }

        const existing = await env.DB.prepare(
          "SELECT id FROM users WHERE phone = ?"
        ).bind(phone).first();

        if (existing) {
          return json({ success: false, error: "Phone number already registered." }, 409);
        }

        const id = createObjectId();
        const passwordHash = await bcrypt.hash(password, 12);

        await env.DB.prepare(`
          INSERT INTO users (id, name, phone, password_hash)
          VALUES (?, ?, ?, ?)
        `).bind(id, name, phone, passwordHash).run();

        const user = await env.DB.prepare(
          "SELECT * FROM users WHERE id = ?"
        ).bind(id).first();

        const token = await signToken(id, env.JWT_SECRET);

        return json({ success: true, token, user: publicUser(user) }, 201);
      }

      if (path === "/api/auth/login" && request.method === "POST") {
        const body = await request.json();
        const phone = normalizePhone(body.phone);
        const password = String(body.password || "");

        if (!/^\d{10,15}$/.test(phone) || !password) {
          return json({ success: false, error: "Phone and password are required." }, 400);
        }

        const phoneCandidates = [phone];

        if (phone.startsWith("234") && phone.length === 13) {
          phoneCandidates.push("0" + phone.slice(3));
        }

        const lookup = await env.DB.prepare(
          "SELECT * FROM users WHERE phone IN (?, ?) LIMIT 2"
        ).bind(
          phoneCandidates[0],
          phoneCandidates[1] || phoneCandidates[0]
        ).all();

        const matchedUsers = lookup.results || [];

        // Fail safely if both phone formats exist as separate accounts.
        if (matchedUsers.length !== 1) {
          return json({ success: false, error: "Invalid phone number or password." }, 401);
        }

        const user = matchedUsers[0];

        if (!(await bcrypt.compare(password, user.password_hash))) {
          return json({ success: false, error: "Invalid phone number or password." }, 401);
        }

        if (!user.is_active) {
          return json({ success: false, error: "Account is inactive." }, 403);
        }

        const token = await signToken(user.id, env.JWT_SECRET);

        return json({ success: true, token, user: publicUser(user) });
      }

      if (path === "/api/auth/me" && request.method === "GET") {
        const authorization = request.headers.get("Authorization") || "";
        const match = authorization.match(/^Bearer\s+(.+)$/i);

        if (!match) {
          return json({ success: false, error: "Authentication required." }, 401);
        }

        const payload = await verifyToken(match[1], env.JWT_SECRET);

        if (!payload) {
          return json({ success: false, error: "Invalid or expired token." }, 401);
        }

        const user = await env.DB.prepare(
          "SELECT * FROM users WHERE id = ?"
        ).bind(payload.sub).first();

        if (!user || !user.is_active) {
          return json({ success: false, error: "Account unavailable." }, 401);
        }

        return json({ success: true, user: publicUser(user) });
      }


        // PHASE1_API_ROUTES

        const authHeader = request.headers.get("Authorization") || "";
        const tokenMatch = authHeader.match(/^Bearer\s+(.+)$/i);
        let currentUser = null;

        if (tokenMatch) {
          const tokenPayload = await verifyToken(tokenMatch[1], env.JWT_SECRET);
          if (tokenPayload) {
            currentUser = await env.DB.prepare(
              "SELECT * FROM users WHERE id = ? AND is_active = 1"
            ).bind(tokenPayload.sub).first();
          }
        }




        // PECONNECT SOCIAL API
        const socialResponse = await handleSocialRequest(
          request,
          env,
          currentUser
        );
        if (socialResponse) return socialResponse;

        // PECONNECT PRIVATE MESSAGING API

        if (url.pathname.startsWith("/api/chats")) {
          if (!currentUser) {
            return json({ success: false, message: "Authentication required." }, 401);
          }

          const chatPath = url.pathname;
          const method = request.method;

          if (chatPath === "/api/chats/private" && method === "POST") {
            let body;
            try {
              body = await request.json();
            } catch {
              return json({ success: false, message: "Invalid JSON." }, 400);
            }

            const recipientId = String(body?.recipientId || "").trim();

            if (!/^[a-f0-9]{24}$/.test(recipientId) || recipientId === currentUser.id) {
              return json({ success: false, message: "Invalid recipient ID." }, 400);
            }

            const recipient = await env.DB.prepare(
              "SELECT id, name FROM users WHERE id = ? AND is_active = 1"
            ).bind(recipientId).first();

            if (!recipient) {
              return json({ success: false, message: "Recipient not found." }, 404);
            }

            const privateKey = [currentUser.id, recipientId].sort().join(":");

            await env.DB.prepare(`
              INSERT INTO conversations (id, type, private_key, created_by)
              VALUES (?, 'private', ?, ?)
              ON CONFLICT(private_key) DO NOTHING
            `).bind(createObjectId(), privateKey, currentUser.id).run();

            const conversation = await env.DB.prepare(
              "SELECT id, type, created_at FROM conversations WHERE private_key = ?"
            ).bind(privateKey).first();

            if (!conversation) {
              return json({ success: false, message: "Conversation creation failed." }, 500);
            }

            await env.DB.batch([
              env.DB.prepare(`
                INSERT OR IGNORE INTO conversation_members
                (conversation_id, user_id, role)
                VALUES (?, ?, 'member')
              `).bind(conversation.id, currentUser.id),
              env.DB.prepare(`
                INSERT OR IGNORE INTO conversation_members
                (conversation_id, user_id, role)
                VALUES (?, ?, 'member')
              `).bind(conversation.id, recipientId)
            ]);

            return json({
              success: true,
              conversation: {
                id: conversation.id,
                type: conversation.type,
                createdAt: conversation.created_at
              },
              recipient: {
                id: recipient.id,
                name: recipient.name
              }
            });
          }

          if (chatPath === "/api/chats" && method === "GET") {
            const result = await env.DB.prepare(`
              SELECT
                c.id,
                c.created_at,
                c.updated_at,
                c.last_message_at,
                peer.id AS peer_id,
                peer.name AS peer_name,
                (
                  SELECT body FROM messages m
                  WHERE m.conversation_id = c.id
                    AND m.deleted_at IS NULL
                  ORDER BY m.created_at DESC, m.id DESC
                  LIMIT 1
                ) AS last_message,
                (
                  SELECT COUNT(*) FROM messages unread
                  WHERE unread.conversation_id = c.id
                    AND unread.sender_id != ?
                    AND unread.deleted_at IS NULL
                    AND unread.created_at > COALESCE(cm.last_read_at, '1970-01-01 00:00:00')
                ) AS unread_count
              FROM conversation_members cm
              JOIN conversations c ON c.id = cm.conversation_id
              JOIN conversation_members pm
                ON pm.conversation_id = c.id
                AND pm.user_id != cm.user_id
              JOIN users peer ON peer.id = pm.user_id
              WHERE cm.user_id = ? AND c.type = 'private'
              ORDER BY c.last_message_at DESC, c.created_at DESC
              LIMIT 100
            `).bind(currentUser.id, currentUser.id).all();

            return json({
              success: true,
              conversations: (result.results || []).map(row => ({
                id: row.id,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                lastMessageAt: row.last_message_at,
                peer: { id: row.peer_id, name: row.peer_name },
                lastMessage: row.last_message,
                unreadCount: Number(row.unread_count || 0)
              }))
            });
          }


          // PECONNECT GROUP MESSAGING API

          if (chatPath === "/api/chats/groups" && method === "POST") {
            let body;
            try {
              body = await request.json();
            } catch {
              return json({ success: false, message: "Invalid JSON." }, 400);
            }

            const name = typeof body?.name === "string" ? body.name.trim() : "";
            const description = typeof body?.description === "string"
              ? body.description.trim()
              : "";

            if (name.length < 2 || name.length > 60 || description.length > 500) {
              return json({
                success: false,
                message: "Group name must be 2–60 characters and description must not exceed 500 characters."
              }, 400);
            }

            const groupId = createObjectId();

            await env.DB.batch([
              env.DB.prepare(`
                INSERT INTO group_chats (id, name, description, created_by)
                VALUES (?, ?, ?, ?)
              `).bind(groupId, name, description, currentUser.id),
              env.DB.prepare(`
                INSERT INTO group_members (group_id, user_id, role, added_by)
                VALUES (?, ?, 'admin', ?)
              `).bind(groupId, currentUser.id, currentUser.id)
            ]);

            return json({
              success: true,
              group: {
                id: groupId,
                name,
                description,
                createdBy: currentUser.id,
                role: "admin"
              }
            }, 201);
          }

          if (chatPath === "/api/chats/groups" && method === "GET") {
            const result = await env.DB.prepare(`
              SELECT
                g.id,
                g.name,
                g.description,
                g.created_by,
                g.created_at,
                g.updated_at,
                g.last_message_at,
                gm.role,
                (
                  SELECT body FROM group_messages m
                  WHERE m.group_id = g.id AND m.deleted_at IS NULL
                  ORDER BY m.created_at DESC, m.id DESC
                  LIMIT 1
                ) AS last_message,
                (
                  SELECT COUNT(*) FROM group_messages unread
                  WHERE unread.group_id = g.id
                    AND unread.sender_id != ?
                    AND unread.deleted_at IS NULL
                    AND (
                      gm.last_read_message_id IS NULL
                      OR unread.created_at > COALESCE((
                        SELECT marker.created_at
                        FROM group_messages marker
                        WHERE marker.id = gm.last_read_message_id
                          AND marker.group_id = g.id
                      ), '')
                      OR (
                        unread.created_at = COALESCE((
                          SELECT marker.created_at
                          FROM group_messages marker
                          WHERE marker.id = gm.last_read_message_id
                            AND marker.group_id = g.id
                        ), '')
                        AND unread.id > gm.last_read_message_id
                      )
                    )
                ) AS unread_count,
                (
                  SELECT COUNT(*) FROM group_members members
                  WHERE members.group_id = g.id AND members.left_at IS NULL
                ) AS member_count
              FROM group_members gm
              JOIN group_chats g ON g.id = gm.group_id
              WHERE gm.user_id = ?
                AND gm.left_at IS NULL
                AND g.is_active = 1
              ORDER BY g.last_message_at DESC, g.created_at DESC
              LIMIT 100
            `).bind(currentUser.id, currentUser.id).all();

            return json({
              success: true,
              groups: (result.results || []).map(row => ({
                id: row.id,
                name: row.name,
                description: row.description,
                createdBy: row.created_by,
                createdAt: row.created_at,
                updatedAt: row.updated_at,
                lastMessageAt: row.last_message_at,
                lastMessage: row.last_message,
                role: row.role,
                memberCount: Number(row.member_count || 0),
                unreadCount: Number(row.unread_count || 0)
              }))
            });
          }

          // PECONNECT: Promote an active group member to admin.
          const promoteAdminMatch = chatPath.match(
            /^\/api\/chats\/groups\/([a-f0-9]{24})\/admins$/
          );

          if (promoteAdminMatch && method === "POST") {
            const groupId = promoteAdminMatch[1];

            const creatorMembership = await env.DB.prepare(`
              SELECT g.created_by
              FROM group_chats g
              JOIN group_members gm ON gm.group_id = g.id
              WHERE g.id = ?
                AND g.is_active = 1
                AND gm.user_id = ?
                AND gm.left_at IS NULL
            `).bind(groupId, currentUser.id).first();

            if (!creatorMembership) {
              return json({ success: false, message: "Group not found." }, 404);
            }

            if (creatorMembership.created_by !== currentUser.id) {
              return json({ success: false, message: "Only the group creator can promote admins." }, 403);
            }

            let body;
            try {
              body = await request.json();
            } catch {
              return json({ success: false, message: "Invalid JSON." }, 400);
            }

            const targetUserId = typeof body?.userId === "string"
              ? body.userId.trim()
              : "";

            if (!/^[a-f0-9]{24}$/.test(targetUserId) ||
                targetUserId === currentUser.id) {
              return json({ success: false, message: "A valid other member ID is required." }, 400);
            }

            const target = await env.DB.prepare(`
              SELECT role
              FROM group_members
              WHERE group_id = ?
                AND user_id = ?
                AND left_at IS NULL
            `).bind(groupId, targetUserId).first();

            if (!target) {
              return json({ success: false, message: "Active group member not found." }, 404);
            }

            if (target.role === "admin") {
              return json({ success: false, message: "This member is already an admin." }, 409);
            }

            await env.DB.prepare(`
              UPDATE group_members
              SET role = 'admin'
              WHERE group_id = ?
                AND user_id = ?
                AND left_at IS NULL
            `).bind(groupId, targetUserId).run();

            return json({
              success: true,
              message: "Group member promoted to admin."
            });
          }


          // PECONNECT: Transfer group ownership.
          const transferOwnershipMatch = chatPath.match(
            /^\/api\/chats\/groups\/([a-f0-9]{24})\/transfer-ownership$/
          );

          if (transferOwnershipMatch && method === "POST") {
            const groupId = transferOwnershipMatch[1];

            const creator = await env.DB.prepare(`
              SELECT g.created_by
              FROM group_chats g
              JOIN group_members gm ON gm.group_id = g.id
              WHERE g.id = ?
                AND g.is_active = 1
                AND gm.user_id = ?
                AND gm.left_at IS NULL
              `).bind(groupId, currentUser.id).first();

            if (!creator) {
              return json({ success: false, message: "Group not found." }, 404);
            }

            if (creator.created_by !== currentUser.id) {
              return json({
                success: false,
                message: "Only the group creator can transfer ownership."
              }, 403);
            }

            let body;
            try {
              body = await request.json();
            } catch {
              return json({ success: false, message: "Invalid JSON." }, 400);
            }

            const targetUserId = typeof body?.userId === "string"
              ? body.userId.trim()
              : "";

            if (!/^[a-f0-9]{24}$/.test(targetUserId) ||
                targetUserId === currentUser.id) {
              return json({
                success: false,
                message: "A valid other member ID is required."
              }, 400);
            }

            const target = await env.DB.prepare(`
              SELECT gm.role
              FROM group_members gm
              JOIN users u ON u.id = gm.user_id AND u.is_active = 1
              WHERE gm.group_id = ?
                AND gm.user_id = ?
                AND gm.left_at IS NULL
            `).bind(groupId, targetUserId).first();

            if (!target) {
              return json({
                success: false,
                message: "Active group member not found."
              }, 404);
            }

            const transferResults = await env.DB.batch([
              env.DB.prepare(`
                UPDATE group_chats
                SET created_by = ?,
                    updated_at = CURRENT_TIMESTAMP
                WHERE id = ?
                  AND created_by = ?
                  AND is_active = 1
                  AND EXISTS (
                    SELECT 1
                    FROM group_members gm
                    JOIN users u ON u.id = gm.user_id AND u.is_active = 1
                    WHERE gm.group_id = ?
                      AND gm.user_id = ?
                      AND gm.left_at IS NULL
                  )
              `).bind(targetUserId, groupId, currentUser.id, groupId, targetUserId),

              env.DB.prepare(`
                UPDATE group_members
                SET role = 'admin'
                WHERE group_id = ?
                  AND user_id = ?
                  AND left_at IS NULL
                  AND EXISTS (
                    SELECT 1 FROM group_chats
                    WHERE id = ? AND created_by = ?
                  )
              `).bind(groupId, currentUser.id, groupId, targetUserId),

              env.DB.prepare(`
                UPDATE group_members
                SET role = 'admin'
                WHERE group_id = ?
                  AND user_id = ?
                  AND left_at IS NULL
                  AND EXISTS (
                    SELECT 1 FROM group_chats
                    WHERE id = ? AND created_by = ?
                  )
              `).bind(groupId, targetUserId, groupId, targetUserId)
            ]);

            if (Number(transferResults[0]?.meta?.changes || 0) !== 1) {
              return json({
                success: false,
                message: "Ownership transfer could not be completed. Please retry."
              }, 409);
            }

            return json({
              success: true,
              message: "Group ownership transferred successfully.",
              newOwnerId: targetUserId
            });
          }

          const groupRoute = chatPath.match(
            /^\/api\/chats\/groups\/([a-f0-9]{24})(?:\/(members|leave|messages)(?:\/([a-f0-9]{24}))?)?$/
          );

          if (groupRoute) {
            const groupId = groupRoute[1];
            const section = groupRoute[2] || "";
            const targetUserId = groupRoute[3] || "";

            const membership = await env.DB.prepare(`
              SELECT gm.role, g.created_by
              FROM group_members gm
              JOIN group_chats g ON g.id = gm.group_id
              WHERE gm.group_id = ?
                AND gm.user_id = ?
                AND gm.left_at IS NULL
                AND g.is_active = 1
            `).bind(groupId, currentUser.id).first();

            if (!membership) {
              return json({ success: false, message: "Group not found." }, 404);
            }

            if (!section && method === "GET") {
              const group = await env.DB.prepare(`
                SELECT id, name, description, created_by, created_at, updated_at
                FROM group_chats
                WHERE id = ? AND is_active = 1
              `).bind(groupId).first();

              const result = await env.DB.prepare(`
                SELECT u.id, u.name, gm.role, gm.joined_at
                FROM group_members gm
                JOIN users u ON u.id = gm.user_id
                WHERE gm.group_id = ?
                  AND gm.left_at IS NULL
                  AND u.is_active = 1
                ORDER BY
                  CASE WHEN gm.role = 'admin' THEN 0 ELSE 1 END,
                  gm.joined_at ASC
              `).bind(groupId).all();

              return json({
                success: true,
                group: {
                  id: group.id,
                  name: group.name,
                  description: group.description,
                  createdBy: group.created_by,
                  createdAt: group.created_at,
                  updatedAt: group.updated_at
                },
                members: (result.results || []).map(row => ({
                  id: row.id,
                  name: row.name,
                  role: row.role,
                  joinedAt: row.joined_at
                }))
              });
            }

            if (section === "members" && !targetUserId && method === "POST") {
              if (membership.role !== "admin") {
                return json({ success: false, message: "Only group admins can add members." }, 403);
              }

              let body;
              try {
                body = await request.json();
              } catch {
                return json({ success: false, message: "Invalid JSON." }, 400);
              }

              if (!Array.isArray(body?.userIds) || body.userIds.length < 1 || body.userIds.length > 50) {
                return json({ success: false, message: "Provide between 1 and 50 user IDs." }, 400);
              }

              const userIds = [...new Set(body.userIds.map(id =>
                typeof id === "string" ? id.trim() : ""
              ))];

              if (userIds.some(id => !/^[a-f0-9]{24}$/.test(id))) {
                return json({ success: false, message: "One or more user IDs are invalid." }, 400);
              }

              const placeholders = userIds.map(() => "?").join(",");
              const activeUsers = await env.DB.prepare(`
                SELECT id FROM users
                WHERE is_active = 1 AND id IN (${placeholders})
              `).bind(...userIds).all();

              if ((activeUsers.results || []).length !== userIds.length) {
                return json({ success: false, message: "One or more users were not found or are inactive." }, 404);
              }

              const statements = userIds
                .filter(id => id !== currentUser.id)
                .map(id => env.DB.prepare(`
                  INSERT INTO group_members (group_id, user_id, role, added_by)
                  VALUES (?, ?, 'member', ?)
                  ON CONFLICT(group_id, user_id) DO UPDATE SET
                    role = CASE
                      WHEN group_members.left_at IS NOT NULL THEN 'member'
                      ELSE group_members.role
                    END,
                    joined_at = CASE
                      WHEN group_members.left_at IS NOT NULL THEN CURRENT_TIMESTAMP
                      ELSE group_members.joined_at
                    END,
                    left_at = NULL,
                    added_by = CASE
                      WHEN group_members.left_at IS NOT NULL THEN excluded.added_by
                      ELSE group_members.added_by
                    END
                  WHERE group_members.left_at IS NOT NULL
                `).bind(groupId, id, currentUser.id));

              const batchResults = statements.length > 0
                ? await env.DB.batch(statements)
                : [];

              const addedCount = batchResults.reduce(
                (total, result) => total + Number(result.meta?.changes || 0),
                0
              );

              return json({
                success: true,
                message: "Group members added.",
                addedCount
              });
            }

            if (section === "members" && targetUserId && method === "DELETE") {
              if (membership.role !== "admin") {
                return json({ success: false, message: "Only group admins can remove members." }, 403);
              }

              const target = await env.DB.prepare(`
                SELECT role FROM group_members
                WHERE group_id = ? AND user_id = ? AND left_at IS NULL
              `).bind(groupId, targetUserId).first();

              if (!target) {
                return json({ success: false, message: "Active group member not found." }, 404);
              }

              if (targetUserId === membership.created_by) {
                return json({ success: false, message: "The group creator cannot be removed." }, 403);
              }

              if (target.role === "admin" && currentUser.id !== membership.created_by) {
                return json({ success: false, message: "Only the group creator can remove another admin." }, 403);
              }

              await env.DB.prepare(`
                UPDATE group_members
                SET left_at = CURRENT_TIMESTAMP
                WHERE group_id = ? AND user_id = ? AND left_at IS NULL
              `).bind(groupId, targetUserId).run();

              return json({ success: true, message: "Member removed from group." });
            }

            if (section === "leave" && method === "POST") {
              if (currentUser.id === membership.created_by) {
                return json({
                  success: false,
                  message: "The group creator must transfer ownership before leaving."
                }, 409);
              }

              if (membership.role === "admin") {
                const otherAdmins = await env.DB.prepare(`
                  SELECT COUNT(*) AS total
                  FROM group_members
                  WHERE group_id = ?
                    AND role = 'admin'
                    AND left_at IS NULL
                    AND user_id != ?
                `).bind(groupId, currentUser.id).first();

                if (Number(otherAdmins?.total || 0) === 0) {
                  return json({
                    success: false,
                    message: "You are the only admin. Promote another member before leaving."
                  }, 409);
                }
              }

              await env.DB.prepare(`
                UPDATE group_members
                SET left_at = CURRENT_TIMESTAMP
                WHERE group_id = ? AND user_id = ? AND left_at IS NULL
              `).bind(groupId, currentUser.id).run();

              return json({ success: true, message: "You have left the group." });
            }

            if (section === "messages" && !targetUserId && method === "GET") {
              const requested = Number(url.searchParams.get("limit") || 30);
              const limit = Number.isInteger(requested)
                ? Math.min(Math.max(requested, 1), 50)
                : 30;

              const before = url.searchParams.get("before");
              let result;

              if (before) {
                if (!/^[a-f0-9]{24}$/.test(before)) {
                  return json({ success: false, message: "Invalid before message ID." }, 400);
                }

                const cursor = await env.DB.prepare(`
                  SELECT created_at, id
                  FROM group_messages
                  WHERE id = ? AND group_id = ?
                `).bind(before, groupId).first();

                if (!cursor) {
                  return json({ success: false, message: "Message cursor not found." }, 404);
                }

                result = await env.DB.prepare(`
                  SELECT id, sender_id, body, created_at, edited_at
                  FROM group_messages
                  WHERE group_id = ?
                    AND deleted_at IS NULL
                    AND (created_at < ? OR (created_at = ? AND id < ?))
                  ORDER BY created_at DESC, id DESC
                  LIMIT ?
                `).bind(groupId, cursor.created_at, cursor.created_at, cursor.id, limit).all();
              } else {
                result = await env.DB.prepare(`
                  SELECT id, sender_id, body, created_at, edited_at
                  FROM group_messages
                  WHERE group_id = ? AND deleted_at IS NULL
                  ORDER BY created_at DESC, id DESC
                  LIMIT ?
                `).bind(groupId, limit).all();
              }

              if (!before && result.results?.length) {
                const latestReadMessage = result.results[0];

                await env.DB.prepare(`
                  UPDATE group_members
                  SET last_read_message_id = ?,
                      last_read_at = ?
                  WHERE group_id = ?
                    AND user_id = ?
                    AND left_at IS NULL
                `).bind(
                  latestReadMessage.id,
                  latestReadMessage.created_at,
                  groupId,
                  currentUser.id
                ).run();
              }

              const messages = (result.results || []).reverse().map(m => ({
                id: m.id,
                senderId: m.sender_id,
                body: m.body,
                createdAt: m.created_at,
                editedAt: m.edited_at
              }));

              return json({ success: true, messages });
            }

            if (section === "messages" && !targetUserId && method === "POST") {
              let body;
              try {
                body = await request.json();
              } catch {
                return json({ success: false, message: "Invalid JSON." }, 400);
              }

              const messageBody = typeof body?.body === "string" ? body.body.trim() : "";

              if (!messageBody || messageBody.length > 5000) {
                return json({
                  success: false,
                  message: "Message must contain between 1 and 5000 characters."
                }, 400);
              }

              const messageId = createObjectId();

              const writeResults = await env.DB.batch([
                env.DB.prepare(`
                  INSERT INTO group_messages (id, group_id, sender_id, body)
                  SELECT ?, ?, ?, ?
                  WHERE EXISTS (
                    SELECT 1
                    FROM group_members gm
                    JOIN group_chats g ON g.id = gm.group_id
                    WHERE gm.group_id = ?
                      AND gm.user_id = ?
                      AND gm.left_at IS NULL
                      AND g.is_active = 1
                  )
                `).bind(
                  messageId,
                  groupId,
                  currentUser.id,
                  messageBody,
                  groupId,
                  currentUser.id
                ),
                env.DB.prepare(`
                  UPDATE group_chats
                  SET last_message_at = CURRENT_TIMESTAMP,
                      updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?
                    AND is_active = 1
                    AND EXISTS (
                      SELECT 1 FROM group_messages
                      WHERE id = ?
                    )
                `).bind(groupId, messageId)
              ]);

              if (Number(writeResults[0]?.meta?.changes || 0) !== 1) {
                return json({
                  success: false,
                  message: "You are no longer an active member of this group."
                }, 403);
              }

              const saved = await env.DB.prepare(`
                SELECT id, sender_id, body, created_at
                FROM group_messages
                WHERE id = ?
              `).bind(messageId).first();

              return json({
                success: true,
                message: {
                  id: saved.id,
                  senderId: saved.sender_id,
                  body: saved.body,
                  createdAt: saved.created_at
                }
              }, 201);
            }

            return json({ success: false, message: "Group endpoint not found or method not allowed." }, 404);
          }

          // END PECONNECT GROUP MESSAGING API


          const match = chatPath.match(/^\/api\/chats\/([a-f0-9]{24})\/messages$/);

          if (match) {
            const conversationId = match[1];

            const member = await env.DB.prepare(`
              SELECT conversation_id FROM conversation_members
              WHERE conversation_id = ? AND user_id = ?
            `).bind(conversationId, currentUser.id).first();

            if (!member) {
              return json({ success: false, message: "Conversation not found." }, 404);
            }

            if (method === "GET") {
              const requested = Number(url.searchParams.get("limit") || 30);
              const limit = Number.isInteger(requested)
                ? Math.min(Math.max(requested, 1), 50)
                : 30;

              const result = await env.DB.prepare(`
                SELECT id, sender_id, body, created_at, edited_at
                FROM messages
                WHERE conversation_id = ? AND deleted_at IS NULL
                ORDER BY created_at DESC, id DESC
                LIMIT ?
              `).bind(conversationId, limit).all();

              await env.DB.prepare(`
                UPDATE conversation_members
                SET last_read_at = CURRENT_TIMESTAMP
                WHERE conversation_id = ? AND user_id = ?
              `).bind(conversationId, currentUser.id).run();

              const messages = (result.results || []).reverse().map(m => ({
                id: m.id,
                senderId: m.sender_id,
                body: m.body,
                createdAt: m.created_at,
                editedAt: m.edited_at
              }));

              return json({ success: true, messages });
            }

            if (method === "POST") {
              let body;
              try {
                body = await request.json();
              } catch {
                return json({ success: false, message: "Invalid JSON." }, 400);
              }

              const messageBody = typeof body?.body === "string"
                ? body.body.trim()
                : "";

              if (!messageBody || messageBody.length > 5000) {
                return json({
                  success: false,
                  message: "Message must contain between 1 and 5000 characters."
                }, 400);
              }

              const messageId = createObjectId();

              await env.DB.batch([
                env.DB.prepare(`
                  INSERT INTO messages (id, conversation_id, sender_id, body)
                  VALUES (?, ?, ?, ?)
                `).bind(messageId, conversationId, currentUser.id, messageBody),
                env.DB.prepare(`
                  UPDATE conversations
                  SET last_message_at = CURRENT_TIMESTAMP,
                      updated_at = CURRENT_TIMESTAMP
                  WHERE id = ?
                `).bind(conversationId)
              ]);

              const saved = await env.DB.prepare(`
                SELECT id, sender_id, body, created_at
                FROM messages WHERE id = ?
              `).bind(messageId).first();

              return json({
                success: true,
                message: {
                  id: saved.id,
                  senderId: saved.sender_id,
                  body: saved.body,
                  createdAt: saved.created_at
                }
              }, 201);
            }

            return json({ success: false, message: "Method not allowed." }, 405);
          }

          return json({ success: false, message: "Chat endpoint not found." }, 404);
        }

        // END PECONNECT PRIVATE MESSAGING API


        // PECONNECT MEDIA API — R2 + D1
        const mediaIdMatch = path.match(/^\/api\/media\/([a-f0-9]{24})$/);
        const isMediaUpload = path === "/api/media/upload";
        const isMediaRequest = isMediaUpload || Boolean(mediaIdMatch);

        if (isMediaRequest) {
          if (!currentUser) {
            return json({
              success: false,
              error: "Authentication required."
            }, 401);
          }

          if (!env.MEDIA) {
            return json({
              success: false,
              error: "Media storage unavailable."
            }, 503);
          }

          if (isMediaUpload && request.method === "POST") {
            const purpose = url.searchParams.get("purpose") || "";
            const allowedPurposes = [
              "profile",
              "post",
              "story",
              "chat",
              "group_chat"
            ];

            if (!allowedPurposes.includes(purpose)) {
              return json({
                success: false,
                error: "Invalid media purpose."
              }, 400);
            }

            const contentType = (
              request.headers.get("Content-Type") || ""
            ).split(";")[0].trim().toLowerCase();

            const imageTypes = [
              "image/jpeg",
              "image/png",
              "image/webp",
              "image/gif"
            ];

            const videoTypes = [
              "video/mp4",
              "video/webm",
              "video/quicktime"
            ];

            let mediaType;
            let maxSize;

            if (imageTypes.includes(contentType)) {
              mediaType = "image";
              maxSize = 10 * 1024 * 1024;
            } else if (videoTypes.includes(contentType)) {
              mediaType = "video";
              maxSize = 50 * 1024 * 1024;
            } else {
              return json({
                success: false,
                error: "Unsupported media content type."
              }, 415);
            }

            const declaredLength = Number(
              request.headers.get("Content-Length") || 0
            );

            if (declaredLength > maxSize) {
              return json({
                success: false,
                error: "Media file exceeds the size limit."
              }, 413);
            }

            // Read the request incrementally and stop at the size limit.
            if (!request.body) {
              return json({
                success: false,
                error: "Media file is empty."
              }, 400);
            }

            const reader = request.body.getReader();
            const chunks = [];
            let sizeBytes = 0;

            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                sizeBytes += value.byteLength;

                if (sizeBytes > maxSize) {
                  await reader.cancel();
                  return json({
                    success: false,
                    error: "Media file exceeds the size limit."
                  }, 413);
                }

                chunks.push(value);
              }
            } finally {
              reader.releaseLock();
            }

            if (sizeBytes === 0) {
              return json({
                success: false,
                error: "Media file is empty."
              }, 400);
            }

            const bodyBytes = new Uint8Array(sizeBytes);
            let offset = 0;

            for (const chunk of chunks) {
              bodyBytes.set(chunk, offset);
              offset += chunk.byteLength;
            }

            // Verify file signatures instead of trusting Content-Type alone.
            const startsWith = (...bytes) =>
              bytes.every((byte, index) => bodyBytes[index] === byte);

            const ascii = (start, length) =>
              String.fromCharCode(...bodyBytes.slice(start, start + length));

            let validSignature = false;

            if (contentType === "image/jpeg") {
              validSignature = startsWith(0xFF, 0xD8, 0xFF);
            } else if (contentType === "image/png") {
              validSignature = startsWith(
                0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A
              );
            } else if (contentType === "image/gif") {
              validSignature =
                ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a";
            } else if (contentType === "image/webp") {
              validSignature =
                ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP";
            } else if (
              contentType === "video/mp4" ||
              contentType === "video/quicktime"
            ) {
              const brand = ascii(8, 4);
              validSignature =
                ascii(4, 4) === "ftyp" &&
                (contentType === "video/quicktime"
                  ? brand === "qt  "
                  : brand !== "qt  ");
            } else if (contentType === "video/webm") {
              validSignature = startsWith(0x1A, 0x45, 0xDF, 0xA3);
            }

            if (!validSignature) {
              return json({
                success: false,
                error: "File content does not match its declared media type."
              }, 415);
            }

            const mediaId = createObjectId();
            const objectKey = `${currentUser.id}/${mediaId}`;

            await env.MEDIA.put(objectKey, bodyBytes, {
              httpMetadata: {
                contentType
              }
            });

            try {
              await env.DB.prepare(`
                INSERT INTO media_objects
                (id, owner_id, object_key, media_type, content_type, size_bytes, purpose)
                VALUES (?, ?, ?, ?, ?, ?, ?)
              `).bind(
                mediaId,
                currentUser.id,
                objectKey,
                mediaType,
                contentType,
                sizeBytes,
                purpose
              ).run();
            } catch (error) {
              await env.MEDIA.delete(objectKey).catch(() => {});
              throw error;
            }

            return json({
              success: true,
              media: {
                id: mediaId,
                mediaType,
                contentType,
                sizeBytes,
                purpose
              }
            }, 201);
          }

          if (mediaIdMatch && request.method === "GET") {
            const mediaId = mediaIdMatch[1];

            const media = await env.DB.prepare(`
              SELECT m.id, m.owner_id, m.object_key, m.media_type,
                     m.content_type, m.size_bytes, m.purpose
              FROM media_objects m
              WHERE m.id = ?
                AND (
                  m.owner_id = ?
                  OR (
                    m.purpose = 'post'
                    AND EXISTS (
                      SELECT 1
                      FROM post_media pm
                      JOIN posts p ON p.id = pm.post_id
                      WHERE pm.media_id = m.id
                        AND p.visibility = 'public'
                        AND p.deleted_at IS NULL
                    )
                  )
                  OR (
                    m.purpose = 'story'
                    AND EXISTS (
                      SELECT 1
                      FROM stories s
                      WHERE s.media_id = m.id
                        AND s.visibility = 'public'
                        AND s.deleted_at IS NULL
                        AND s.expires_at > CURRENT_TIMESTAMP
                    )
                  )
                )
            `).bind(
              mediaId,
              currentUser.id
            ).first();

            if (!media) {
              return json({
                success: false,
                error: "Media not found."
              }, 404);
            }

            const object = await env.MEDIA.get(media.object_key);

            if (!object) {
              return json({
                success: false,
                error: "Media file not found in storage."
              }, 404);
            }

            const headers = new Headers({
              "Content-Type": object.httpMetadata?.contentType || media.content_type,
              "Content-Length": String(object.size ?? media.size_bytes),
              "Cache-Control": "private, no-store",
              "X-Content-Type-Options": "nosniff",
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Allow-Methods": "GET, OPTIONS"
            });

            return new Response(object.body, {
              status: 200,
              headers
            });
          }

          return json({
            success: false,
            error: "Method not allowed."
          }, 405);
        }

        // END PECONNECT MEDIA API

        const protectedPaths = [
          "/api/contacts/lookup",
          "/api/subscription/",
          "/api/subscription/auto-renew",
          "/api/wallet/",
          "/api/wallet/transactions",
          "/api/calls/history"
        ];

        if (protectedPaths.includes(path) && !currentUser) {
          return json({ success: false, message: "Authentication required." }, 401);
        }

        if (path === "/api/contacts/lookup" && request.method === "POST") {
          const body = await request.json();
          if (!Array.isArray(body.phones) || body.phones.length > 100) {
            return json({ success: false, message: "A maximum of 100 phone numbers is allowed." }, 400);
          }

          const phones = [...new Set(body.phones.map(normalizePhone)
            .filter(phone => /^\d{10,15}$/.test(phone)))];

          if (!phones.length) return json({ success: true, contacts: [] });

          const placeholders = phones.map(() => "?").join(",");
          const result = await env.DB.prepare(
            `SELECT id, name, phone FROM users WHERE phone IN (${placeholders}) AND is_active = 1`
          ).bind(...phones).all();

          return json({
            success: true,
            contacts: (result.results || []).map(user => ({
              id: user.id,
              name: user.name,
              phone: user.phone,
              registered: true
            }))
          });
        }

        if (path === "/api/subscription/" && request.method === "GET") {
          let status = currentUser.subscription_status || "inactive";
          const expiresAt = currentUser.subscription_expires_at || null;

          if (status === "active" && (!expiresAt || new Date(expiresAt).getTime() <= Date.now())) {
            status = "expired";
          }

          return json({
            success: true,
            subscription: {
              status,
              expiresAt,
              autoRenew: Boolean(currentUser.auto_renew),
              priceNaira: 500,
              billingPeriod: "monthly",
              canInitiateOutgoingCalls: status === "active" || currentUser.is_super_admin === 1,
              incomingCallsFree: true
            }
          });
        }

        if (path === "/api/subscription/auto-renew" && request.method === "PATCH") {
          const body = await request.json();

          if (body.enabled !== false) {
            return json({
              success: false,
              message: "Auto-renew can only be disabled until payment consent is implemented."
            }, 409);
          }

          await env.DB.prepare(
            "UPDATE users SET auto_renew = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
          ).bind(currentUser.id).run();

          return json({ success: true, message: "Auto-renew disabled." });
        }

        if (path === "/api/wallet/" && request.method === "GET") {
          const balanceKobo = Number(currentUser.wallet_balance_kobo || 0);

          return json({
            success: true,
            wallet: {
              balanceKobo,
              balanceNaira: balanceKobo / 100,
              currency: "NGN"
            }
          });
        }

        if (path === "/api/wallet/transactions" && request.method === "GET") {
          const result = await env.DB.prepare(`
            SELECT type, status, amount_kobo, currency, reference,
                   description, created_at, completed_at
            FROM wallet_transactions
            WHERE user_id = ?
            ORDER BY created_at DESC
            LIMIT 50
          `).bind(currentUser.id).all();

          return json({
            success: true,
            transactions: (result.results || []).map(tx => ({
              type: tx.type,
              status: tx.status,
              amountKobo: Number(tx.amount_kobo),
              amountNaira: Number(tx.amount_kobo) / 100,
              currency: tx.currency,
              reference: tx.reference,
              description: tx.description,
              createdAt: tx.created_at,
              completedAt: tx.completed_at
            }))
          });
        }



        // PECONNECT_CALL_HISTORY_API
        if (path === "/api/calls/history") {
          if (request.method !== "GET") {
            return json({ success: false, message: "Method not allowed." }, 405);
          }

          const page = Math.max(
            1,
            Math.floor(Number(url.searchParams.get("page")) || 1)
          );
          const limit = Math.min(
            50,
            Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 20))
          );
          const offset = (page - 1) * limit;

          const countResult = await env.DB.prepare(`
            SELECT COUNT(*) AS total
            FROM call_records
            WHERE caller_id = ? OR receiver_id = ?
          `).bind(currentUser.id, currentUser.id).first();

          const result = await env.DB.prepare(`
            SELECT
              cr.id,
              cr.caller_id,
              cr.receiver_id,
              cr.call_type,
              cr.status,
              cr.started_at,
              cr.ended_at,
              cr.duration_seconds,
              cr.created_at,
              other.name AS other_user_name
            FROM call_records cr
            LEFT JOIN users other
              ON other.id = CASE
                WHEN cr.caller_id = ? THEN cr.receiver_id
                ELSE cr.caller_id
              END
            WHERE cr.caller_id = ? OR cr.receiver_id = ?
            ORDER BY cr.created_at DESC
            LIMIT ? OFFSET ?
          `).bind(
            currentUser.id,
            currentUser.id,
            currentUser.id,
            limit,
            offset
          ).all();

          const total = Number(countResult?.total || 0);

          return json({
            success: true,
            calls: (result.results || []).map(call => ({
              id: call.id,
              direction: call.receiver_id === currentUser.id ? "incoming" : "outgoing",
              otherUserId: call.caller_id === currentUser.id
                ? call.receiver_id
                : call.caller_id,
              otherUserName: call.other_user_name || "PECONNECT user",
              callType: call.call_type,
              status: call.status,
              startedAt: call.started_at,
              endedAt: call.ended_at,
              durationSeconds: Number(call.duration_seconds || 0),
              createdAt: call.created_at
            })),
            pagination: {
              page,
              limit,
              total,
              totalPages: Math.ceil(total / limit)
            }
          });
        }

        // PECONNECT_ADMIN_API

        if (path.startsWith("/api/admin/")) {
          if (!currentUser) {
            return json({ success: false, message: "Authentication required." }, 401);
          }

          if (currentUser.role !== "admin") {
            return json({ success: false, message: "Admin access required." }, 403);
          }

          if (path === "/api/admin/overview" && request.method === "GET") {
            const stats = await env.DB.prepare(`
              SELECT
                COUNT(*) AS totalUsers,
                SUM(CASE WHEN is_active = 1 THEN 1 ELSE 0 END) AS activeAccounts,
                SUM(CASE WHEN is_active = 0 THEN 1 ELSE 0 END) AS inactiveAccounts,
                SUM(CASE WHEN subscription_status = 'active'
                  AND subscription_expires_at IS NOT NULL
                  AND subscription_expires_at > CURRENT_TIMESTAMP
                  THEN 1 ELSE 0 END) AS activeSubscriptions,
                SUM(CASE WHEN subscription_status = 'expired'
                  OR (subscription_status = 'active'
                  AND (subscription_expires_at IS NULL
                  OR subscription_expires_at <= CURRENT_TIMESTAMP))
                  THEN 1 ELSE 0 END) AS expiredSubscriptions,
                SUM(CASE WHEN role = 'admin' AND is_active = 1
                  THEN 1 ELSE 0 END) AS activeAdmins
              FROM users
            `).first();

            return json({ success: true, overview: stats });
          }

          if (path === "/api/admin/users" && request.method === "GET") {
            const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
            const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit")) || 20));
            const search = (url.searchParams.get("search") || "").trim();
            const role = url.searchParams.get("role");
            const account = url.searchParams.get("account");
            const subscription = url.searchParams.get("subscription");

            const conditions = [];
            const values = [];

            if (search) {
              conditions.push("(name LIKE ? OR phone LIKE ?)");
              values.push(`%${search}%`, `%${search}%`);
            }

            if (role === "user" || role === "admin") {
              conditions.push("role = ?");
              values.push(role);
            }

            if (account === "active" || account === "inactive") {
              conditions.push("is_active = ?");
              values.push(account === "active" ? 1 : 0);
            }

            if (subscription === "active") {
              conditions.push("subscription_status = 'active' AND subscription_expires_at > CURRENT_TIMESTAMP");
            } else if (subscription === "expired") {
              conditions.push("(subscription_status = 'expired' OR (subscription_status = 'active' AND (subscription_expires_at IS NULL OR subscription_expires_at <= CURRENT_TIMESTAMP)))");
            } else if (subscription === "inactive") {
              conditions.push("subscription_status = 'inactive'");
            }

            const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";

            const count = await env.DB.prepare(
              `SELECT COUNT(*) AS total FROM users ${where}`
            ).bind(...values).first();

            const result = await env.DB.prepare(`
              SELECT id, name, phone, role, is_active,
                     subscription_status, subscription_expires_at,
                     auto_renew, created_at
              FROM users
              ${where}
              ORDER BY created_at DESC, id DESC
              LIMIT ? OFFSET ?
            `).bind(...values, limit, (page - 1) * limit).all();

            return json({
              success: true,
              users: (result.results || []).map(user => ({
                id: user.id,
                name: user.name,
                phone: user.phone,
                role: user.role,
                isActive: Boolean(user.is_active),
                subscription: {
                  status: user.subscription_status,
                  expiresAt: user.subscription_expires_at,
                  autoRenew: Boolean(user.auto_renew)
                },
                createdAt: user.created_at
              })),
              pagination: {
                page,
                limit,
                total: Number(count.total || 0),
                totalPages: Math.ceil(Number(count.total || 0) / limit)
              }
            });
          }

          const statusMatch = path.match(/^\/api\/admin\/users\/([a-f0-9]{24})\/status$/i);

          if (statusMatch && request.method === "PATCH") {
            const targetId = statusMatch[1].toLowerCase();
            const body = await request.json();

            if (typeof body.isActive !== "boolean") {
              return json({ success: false, message: "isActive must be true or false." }, 400);
            }

            if (targetId === currentUser.id && body.isActive === false) {
              return json({ success: false, message: "You cannot deactivate your own account." }, 400);
            }

            const result = await env.DB.prepare(`
              UPDATE users
              SET is_active = ?, updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
              AND (
                ? = 1
                OR role != 'admin'
                OR (SELECT COUNT(*) FROM users WHERE role = 'admin' AND is_active = 1) > 1
              )
            `).bind(body.isActive ? 1 : 0, targetId, body.isActive ? 1 : 0).run();

            if (!result.meta.changes) {
              const target = await env.DB.prepare(
                "SELECT id, role, is_active FROM users WHERE id = ?"
              ).bind(targetId).first();

              if (!target) {
                return json({ success: false, message: "User not found." }, 404);
              }

              if (target.role === "admin" && target.is_active) {
                return json({ success: false, message: "Cannot deactivate the last active admin." }, 409);
              }

              return json({ success: false, message: "No changes made." }, 400);
            }

            return json({ success: true, message: "User status updated." });
          }
        }


        // PECONNECT_PAYSTACK_FUNDING

        if (
          (path === "/api/wallet/funding/initialize" ||
           path === "/api/wallet/funding/verify")
          && !currentUser
        ) {
          return json({ success: false, message: "Authentication required." }, 401);
        }

        if (path === "/api/wallet/funding/initialize" && request.method === "POST") {
          if (!env.PAYSTACK_SECRET_KEY) {
            return json({ success: false, message: "Payment service is not configured." }, 503);
          }

          const body = await request.json();
          const amountNaira = Number(body.amountNaira);

          if (!Number.isSafeInteger(amountNaira) ||
              amountNaira < 100 ||
              amountNaira > 1000000) {
            return json({ success: false, message: "Funding amount must be between ₦100 and ₦1,000,000." }, 400);
          }

          const amountKobo = amountNaira * 100;
          const reference = `PCW-${Date.now()}-${Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, "0")).join("")}`;

          await env.DB.prepare(`
            INSERT INTO wallet_transactions
              (id, user_id, type, status, amount_kobo, currency, reference, description)
            VALUES (?, ?, 'funding', 'pending', ?, 'NGN', ?, ?)
          `).bind(
            createObjectId(),
            currentUser.id,
            amountKobo,
            reference,
            "Wallet funding"
          ).run();

          let paymentResponse;

          try {
            const response = await fetch("https://api.paystack.co/transaction/initialize", {
              method: "POST",
              headers: {
                "Authorization": `Bearer ${env.PAYSTACK_SECRET_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                email: `user-${currentUser.id}@users.peconnect.name.ng`,
                amount: amountKobo,
                currency: "NGN",
                reference,
                metadata: {
                  userId: currentUser.id,
                  purpose: "PECONNECT wallet funding"
                }
              })
            });

            paymentResponse = await response.json();

            if (!response.ok || !paymentResponse.status ||
                !paymentResponse.data?.authorization_url) {
              throw new Error("Paystack initialization failed.");
            }
          } catch (error) {
            await env.DB.prepare(`
              UPDATE wallet_transactions
              SET status = 'failed'
              WHERE reference = ? AND user_id = ? AND status = 'pending'
            `).bind(reference, currentUser.id).run();

            console.error("Paystack initialize error:", error);
            return json({ success: false, message: "Unable to initialize payment." }, 502);
          }

          await env.DB.prepare(`
            UPDATE wallet_transactions
            SET paystack_reference = ?
            WHERE reference = ? AND user_id = ?
          `).bind(
            paymentResponse.data.reference || reference,
            reference,
            currentUser.id
          ).run();

          return json({
            success: true,
            authorizationUrl: paymentResponse.data.authorization_url,
            reference,
            amountNaira,
            currency: "NGN"
          });
        }

        if (path === "/api/wallet/funding/verify" && request.method === "POST") {
          if (!env.PAYSTACK_SECRET_KEY) {
            return json({ success: false, message: "Payment service is not configured." }, 503);
          }

          const body = await request.json();
          const reference = String(body.reference || "").trim();

          if (!reference || reference.length > 100 ||
              !/^[A-Za-z0-9.=-]+$/.test(reference)) {
            return json({ success: false, message: "Invalid payment reference." }, 400);
          }

          const transaction = await env.DB.prepare(`
            SELECT * FROM wallet_transactions
            WHERE reference = ? AND user_id = ? AND type = 'funding'
          `).bind(reference, currentUser.id).first();

          if (!transaction) {
            return json({ success: false, message: "Funding transaction not found." }, 404);
          }

          if (transaction.status === "successful") {
            const wallet = await env.DB.prepare(
              "SELECT wallet_balance_kobo FROM users WHERE id = ?"
            ).bind(currentUser.id).first();

            return json({
              success: true,
              credited: false,
              alreadyCredited: true,
              status: "successful",
              balanceKobo: Number(wallet.wallet_balance_kobo)
            });
          }

          if (transaction.status !== "pending") {
            return json({ success: false, message: "This funding transaction is not pending.", status: transaction.status }, 409);
          }

          let verification;

          try {
            const response = await fetch(
              `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
              {
                headers: {
                  "Authorization": `Bearer ${env.PAYSTACK_SECRET_KEY}`,
                  "Content-Type": "application/json"
                }
              }
            );

            verification = await response.json();

            if (!response.ok || !verification.status || !verification.data) {
              throw new Error("Paystack verification failed.");
            }
          } catch (error) {
            console.error("Paystack verify error:", error);
            return json({ success: false, message: "Unable to verify payment right now." }, 502);
          }

          const payment = verification.data;

          if (payment.status !== "success") {
            if (["failed", "abandoned"].includes(payment.status)) {
              await env.DB.prepare(`
                UPDATE wallet_transactions
                SET status = 'failed'
                WHERE id = ? AND status = 'pending'
              `).bind(transaction.id).run();
            }

            return json({
              success: false,
              message: "Payment has not been confirmed.",
              status: payment.status
            }, 402);
          }

          if (
            payment.reference !== reference ||
            Number(payment.amount) !== Number(transaction.amount_kobo) ||
            payment.currency !== "NGN"
          ) {
            return json({ success: false, message: "Payment details do not match this transaction." }, 409);
          }

          const results = await env.DB.batch([
            env.DB.prepare(`
              UPDATE users
              SET wallet_balance_kobo = wallet_balance_kobo + ?,
                  updated_at = CURRENT_TIMESTAMP
              WHERE id = ?
              AND EXISTS (
                SELECT 1 FROM wallet_transactions
                WHERE id = ? AND status = 'pending'
              )
            `).bind(transaction.amount_kobo, currentUser.id, transaction.id),

            env.DB.prepare(`
              UPDATE wallet_transactions
              SET status = 'successful',
                  verified_at = CURRENT_TIMESTAMP,
                  completed_at = CURRENT_TIMESTAMP
              WHERE id = ? AND status = 'pending'
            `).bind(transaction.id)
          ]);

          const credited = Number(results[0]?.meta?.changes || 0) === 1;

          const wallet = await env.DB.prepare(
            "SELECT wallet_balance_kobo FROM users WHERE id = ?"
          ).bind(currentUser.id).first();

          return json({
            success: true,
            credited,
            alreadyCredited: !credited,
            status: "successful",
            balanceKobo: Number(wallet.wallet_balance_kobo)
          });
        }

        return json({ success: false, error: "Route not found." }, 404);
    } catch (error) {
      console.error("PECONNECT API error:", error);
      return json({ success: false, error: "Internal server error." }, 500);
    }
  }
};
