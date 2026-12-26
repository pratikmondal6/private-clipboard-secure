const ROOM_ID_RE = /^[A-Za-z0-9_-]{32}$/;
const UPDATE_ID_RE = /^[A-Za-z0-9_-]{32}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MESSAGE_CHARS = 3_500_000;
const MAX_ROOM_BYTES = 20 * 1024 * 1024;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    if (!env.APP_ORIGIN || origin !== env.APP_ORIGIN) return new Response('Origin not allowed', { status: 403 });

    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json({ ok: true, service: 'live-shared-note' });
    }

    const match = /^\/ws\/([A-Za-z0-9_-]{32})$/.exec(url.pathname);
    if (!match) return new Response('Not found', { status: 404 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 });
    }

    // This namespace enforces Cloudflare's EU data jurisdiction for room storage.
    const euRooms = env.ROOMS.jurisdiction('eu');
    const id = euRooms.idFromName(match[1]);
    const room = euRooms.get(id, { locationHint: 'weur' });
    return room.fetch(request);
  }
};

export class LiveRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 });
    }

    const now = Date.now();
    const expiresAt = await this.ctx.storage.get('expiresAt');
    if (expiresAt && expiresAt <= now) await this.ctx.storage.deleteAll();

    await this.ctx.storage.put('expiresAt', now + TTL_MS);
    await this.ctx.storage.setAlarm(now + TTL_MS);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ joinedAt: now });

    const stored = await this.ctx.storage.list({ prefix: 'update:' });
    for (const [, packet] of stored) server.send(packet);
    server.send(JSON.stringify({ t: 'ready' }));
    this.broadcastPresence();

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_CHARS) {
      socket.send(JSON.stringify({ t: 'error', message: 'Update too large. Paste a smaller screenshot.' }));
      return;
    }

    let packet;
    try { packet = JSON.parse(message); } catch { return; }
    if (packet?.t !== 'u' || !UPDATE_ID_RE.test(packet.id || '') ||
        !B64URL_RE.test(packet.iv || '') || packet.iv.length !== 16 ||
        !B64URL_RE.test(packet.data || '') || packet.data.length < 22) return;

    const seenKey = `seen:${packet.id}`;
    if (await this.ctx.storage.get(seenKey)) {
      socket.send(JSON.stringify({ t: 'ack', id: packet.id }));
      return;
    }

    const bytesUsed = Number(await this.ctx.storage.get('bytesUsed')) || 0;
    const encodedBytes = new TextEncoder().encode(message).byteLength;
    if (bytesUsed + encodedBytes > MAX_ROOM_BYTES) {
      socket.send(JSON.stringify({ t: 'error', message: 'This shared page reached its temporary 20 MB limit. Create a new page link.' }));
      return;
    }

    const sequence = (Number(await this.ctx.storage.get('sequence')) || 0) + 1;
    const updateKey = `update:${String(sequence).padStart(10, '0')}`;
    const now = Date.now();
    await this.ctx.storage.put({
      [updateKey]: message,
      [seenKey]: sequence,
      sequence,
      bytesUsed: bytesUsed + encodedBytes,
      expiresAt: now + TTL_MS
    });
    await this.ctx.storage.setAlarm(now + TTL_MS);

    socket.send(JSON.stringify({ t: 'ack', id: packet.id }));
    for (const peer of this.ctx.getWebSockets()) {
      if (peer === socket) continue;
      try { peer.send(message); } catch { /* disconnected peer */ }
    }
  }

  webSocketClose() {
    this.broadcastPresence();
  }

  webSocketError() {
    this.broadcastPresence();
  }

  broadcastPresence() {
    const message = JSON.stringify({ t: 'presence', count: this.ctx.getWebSockets().length });
    for (const peer of this.ctx.getWebSockets()) {
      try { peer.send(message); } catch { /* disconnected peer */ }
    }
  }

  async alarm() {
    for (const socket of this.ctx.getWebSockets()) {
      try { socket.close(4000, 'This shared page expired after 24 hours of inactivity.'); } catch { /* ignore */ }
    }
    await this.ctx.storage.deleteAll();
  }
}
