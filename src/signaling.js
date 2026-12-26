import { DurableObject } from "cloudflare:workers";

export class SignalingRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.clients = new Map();

    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment();
      if (attachment?.userId) {
        this.clients.set(attachment.userId, ws);
      }
    }
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("WebSocket required", { status: 426 });
    }

    const userId = request.headers.get("X-PECONNECT-USER-ID");

    if (!userId || !/^[a-f0-9]{24}$/i.test(userId)) {
      return new Response("Unauthorized", { status: 401 });
    }

    const existing = this.findSocket(userId);

    if (existing) {
      existing.close(4001, "New connection established");
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];

    this.ctx.acceptWebSocket(server);
    const canInitiateCalls =
      request.headers.get("X-PECONNECT-CAN-INITIATE-CALL") === "true";

    server.serializeAttachment({ userId, canInitiateCalls });

    this.clients.set(userId, server);

    server.send(JSON.stringify({
      type: "authenticated",
      success: true,
      userId
    }));

    return new Response(null, {
      status: 101,
      webSocket: client
    });
  }

  findSocket(userId) {
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = ws.deserializeAttachment();

      if (
        attachment?.userId === userId &&
        ws.readyState === WebSocket.OPEN
      ) {
        return ws;
      }
    }

    return null;
  }

  async getCalls() {
    return (await this.ctx.storage.get("active_calls")) || {};
  }

  async saveCalls(calls) {
    await this.ctx.storage.put("active_calls", calls);
  }

  async updateCallRecord(call, status, endedAt = new Date().toISOString()) {
    const started = call.startedAt ? Date.parse(call.startedAt) : NaN;
    const ended = Date.parse(endedAt);
    const duration = status === "ended" && Number.isFinite(started)
      ? Math.max(0, Math.floor((ended - started) / 1000))
      : 0;

    await this.env.DB.prepare(`
      UPDATE call_records
      SET status = ?, ended_at = ?, duration_seconds = ?
      WHERE id = ?
    `).bind(status, endedAt, duration, call.callId).run();
  }

  async scheduleCallAlarm(calls) {
    const expiries = Object.values(calls)
      .filter(call => call.status === "ringing" && call.expiresAt)
      .map(call => call.expiresAt);

    if (expiries.length) {
      await this.ctx.storage.setAlarm(Math.min(...expiries));
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async alarm() {
    const calls = await this.getCalls();
    const now = Date.now();
    let changed = false;

    for (const [callId, call] of Object.entries(calls)) {
      if (call.status === "ringing" && call.expiresAt <= now) {
        await this.updateCallRecord(call, "missed");
        delete calls[callId];
        changed = true;

        await this.sendTo(call.caller, {
          type: "call:ended",
          callId,
          from: call.receiver
        });

        await this.sendTo(call.receiver, {
          type: "call:ended",
          callId,
          from: call.caller
        });
      }
    }

    if (changed) {
      await this.saveCalls(calls);
    }

    await this.scheduleCallAlarm(calls);
  }

  async sendTo(userId, data) {
    const ws = this.findSocket(userId);

    if (!ws) return false;

    try {
      ws.send(JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }

  async webSocketMessage(ws, message) {
    const attachment = ws.deserializeAttachment();
    const userId = attachment?.userId;

    if (!userId) {
      ws.close(1008, "Unauthorized");
      return;
    }

    if (typeof message !== "string" || message.length > 65536) {
      ws.send(JSON.stringify({
        type: "error",
        message: "Invalid or oversized message."
      }));
      return;
    }

    let data;

    try {
      data = JSON.parse(message);
    } catch {
      ws.send(JSON.stringify({
        type: "error",
        message: "Invalid JSON message."
      }));
      return;
    }

    if (!data || typeof data.type !== "string") {
      ws.send(JSON.stringify({
        type: "error",
        message: "Invalid event."
      }));
      return;
    }

    if (data.type === "call:start") {
      await this.startCall(ws, userId, data);
      return;
    }

    if (data.type === "call:accept") {
      await this.acceptCall(ws, userId, data);
      return;
    }

    if (data.type === "call:reject") {
      await this.finishCall(userId, data.callId, "call:rejected", true);
      return;
    }

    if (data.type === "call:end") {
      await this.finishCall(userId, data.callId, "call:ended", false);
      return;
    }

    if (
      ["webrtc:offer", "webrtc:answer", "webrtc:ice"].includes(data.type)
    ) {
      await this.forwardWebRTC(userId, data);
      return;
    }

    ws.send(JSON.stringify({
      type: "error",
      message: "Unsupported signaling event."
    }));
  }

  async startCall(ws, userId, data) {
    const attachment = ws.deserializeAttachment();

    if (!attachment?.canInitiateCalls) {
      ws.send(JSON.stringify({
        type: "error",
        message: "An active subscription is required to start calls."
      }));
      return;
    }

    const receiverId = String(data.to || "").toLowerCase();
    const mode = data.mode;

    if (
      !/^[a-f0-9]{24}$/.test(receiverId) ||
      receiverId === userId ||
      !["voice", "video"].includes(mode)
    ) {
      ws.send(JSON.stringify({
        type: "error",
        message: "Invalid call request."
      }));
      return;
    }

    const receiverUser = await this.env.DB.prepare(`
      SELECT id FROM users WHERE id = ?
    `).bind(receiverId).first();

    if (!receiverUser) {
      ws.send(JSON.stringify({
        type: "error",
        message: "User not found."
      }));
      return;
    }

    const calls = await this.getCalls();
    let staleCallsRemoved = false;
    const now = Date.now();

    for (const [id, call] of Object.entries(calls)) {
      if (
        call.status === "ringing" &&
        call.expiresAt &&
        call.expiresAt <= now
      ) {
        await this.updateCallRecord(call, "missed");
        delete calls[id];
        staleCallsRemoved = true;
      }
    }

    if (staleCallsRemoved) {
      await this.saveCalls(calls);
      await this.scheduleCallAlarm(calls);
    }

    const receiver = this.findSocket(receiverId);

    if (!receiver) {
      await this.env.DB.prepare(`
        INSERT INTO call_records
          (id, caller_id, receiver_id, call_type, status, ended_at)
        VALUES (?, ?, ?, ?, 'missed', CURRENT_TIMESTAMP)
      `).bind(
        crypto.randomUUID(),
        userId,
        receiverId,
        mode
      ).run();

      ws.send(JSON.stringify({
        type: "error",
        message: "User is offline."
      }));
      return;
    }

    for (const call of Object.values(calls)) {
      if (
        call.caller === userId ||
        call.receiver === userId ||
        call.caller === receiverId ||
        call.receiver === receiverId
      ) {
        ws.send(JSON.stringify({
          type: "error",
          message: "One of the users is already in a call."
        }));
        return;
      }
    }

    const callId = crypto.randomUUID();

    calls[callId] = {
      callId,
      caller: userId,
      receiver: receiverId,
      mode,
      status: "ringing",
      expiresAt: Date.now() + 60000
    };

    await this.env.DB.prepare(`
      INSERT INTO call_records
        (id, caller_id, receiver_id, call_type, status)
      VALUES (?, ?, ?, ?, 'ringing')
    `).bind(
      callId,
      userId,
      receiverId,
      mode
    ).run();

    await this.saveCalls(calls);
    await this.scheduleCallAlarm(calls);

    ws.send(JSON.stringify({
      type: "call:started",
      callId,
      to: receiverId,
      mode
    }));

    receiver.send(JSON.stringify({
      type: "call:incoming",
      callId,
      from: userId,
      mode
    }));
  }

  async acceptCall(ws, userId, data) {
    const calls = await this.getCalls();
    const call = calls[data.callId];

    if (
      !call ||
      call.receiver !== userId ||
      call.status !== "ringing" ||
      call.expiresAt < Date.now()
    ) {
      ws.send(JSON.stringify({
        type: "error",
        message: "Call cannot be accepted."
      }));
      return;
    }

    call.status = "accepted";
    call.startedAt = new Date().toISOString();
    call.expiresAt = null;

    await this.env.DB.prepare(`
      UPDATE call_records
      SET status = 'answered',
          started_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(call.callId).run();

    await this.saveCalls(calls);
    await this.scheduleCallAlarm(calls);

    await this.sendTo(call.caller, {
      type: "call:accepted",
      callId: call.callId,
      from: userId
    });

    ws.send(JSON.stringify({
      type: "call:accepted",
      callId: call.callId,
      from: userId
    }));
  }

  async forwardWebRTC(userId, data) {
    const calls = await this.getCalls();
    const call = calls[data.callId];

    if (!call || call.status !== "accepted") return;

    const isCaller = call.caller === userId;
    const isReceiver = call.receiver === userId;

    if (!isCaller && !isReceiver) return;
    if (data.type === "webrtc:offer" && !isCaller) return;
    if (data.type === "webrtc:answer" && !isReceiver) return;

    const target = isCaller ? call.receiver : call.caller;

    await this.sendTo(target, {
      type: data.type,
      callId: call.callId,
      from: userId,
      payload: data.payload
    });
  }

  async finishCall(userId, callId, eventType, receiverOnly) {
    const calls = await this.getCalls();
    const call = calls[callId];

    if (!call) return;

    if (receiverOnly) {
      if (call.receiver !== userId || call.status !== "ringing") return;
    } else if (call.caller !== userId && call.receiver !== userId) {
      return;
    }

    const otherUser = call.caller === userId
      ? call.receiver
      : call.caller;

    let recordStatus;

    if (receiverOnly) {
      recordStatus = "rejected";
    } else if (call.status === "accepted") {
      recordStatus = "ended";
    } else if (call.caller === userId) {
      recordStatus = "cancelled";
    } else {
      recordStatus = "missed";
    }

    await this.updateCallRecord(call, recordStatus);

    delete calls[callId];
    await this.saveCalls(calls);
    await this.scheduleCallAlarm(calls);

    await this.sendTo(otherUser, {
      type: eventType,
      callId,
      from: userId
    });

    await this.sendTo(userId, {
      type: eventType,
      callId,
      from: userId
    });
  }

  async webSocketClose(ws, code, reason) {
    const attachment = ws.deserializeAttachment();
    const userId = attachment?.userId;

    if (!userId) return;

    const currentSocket = this.clients.get(userId);

    // Ignore closure of an old connection after a newer one is established.
    if (currentSocket && currentSocket !== ws) return;

    if (currentSocket === ws) {
      this.clients.delete(userId);
    }

    const calls = await this.getCalls();

    for (const [callId, call] of Object.entries(calls)) {
      if (call.caller === userId || call.receiver === userId) {
        const otherUser = call.caller === userId
          ? call.receiver
          : call.caller;

        const recordStatus = call.status === "accepted"
          ? "ended"
          : call.caller === userId
            ? "cancelled"
            : "missed";

        await this.updateCallRecord(call, recordStatus);

        await this.sendTo(otherUser, {
          type: "call:ended",
          callId,
          from: userId
        });

        delete calls[callId];
      }
    }

    await this.saveCalls(calls);
    await this.scheduleCallAlarm(calls);
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
