import bcrypt from "bcryptjs";

const json = (data, status = 200) =>
  Response.json(data, {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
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
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Content-Type, Authorization",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
        }
      });
    }

    if (!env.DB) return json({ success: false, error: "Database unavailable." }, 500);

    try {
      if (path === "/health" && request.method === "GET") {
        return json({ success: true, service: "PECONNECT API" });
      }

      if (!env.JWT_SECRET) return json({ success: false, error: "JWT secret not configured." }, 500);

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

        const id = crypto.randomUUID();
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

        const user = await env.DB.prepare(
          "SELECT * FROM users WHERE phone = ?"
        ).bind(phone).first();

        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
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

      return json({ success: false, error: "Route not found." }, 404);
    } catch (error) {
      console.error("PECONNECT API error:", error);
      return json({ success: false, error: "Internal server error." }, 500);
    }
  }
};
