const UPDATE_ID_RE = /^[A-Za-z0-9_-]{32}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const CAPABILITY_RE = /^[A-Za-z0-9_-]{43}$/;
const TTL_MS = 72 * 60 * 60 * 1000;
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

function base64UrlToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function hashCapability(token) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

function send(socket, payload) {
  try { socket.send(JSON.stringify(payload)); } catch { /* disconnected socket */ }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    if (!env.APP_ORIGIN || origin !== env.APP_ORIGIN) return new Response('Origin not allowed', { status: 403 });

    if (request.method === 'GET' && url.pathname === '/api/health') {
      return json({ ok: true, service: 'live-shared-note', roomTtlHours: 72 });
    }

    const match = /^\/ws\/([A-Za-z0-9_-]{32})$/.exec(url.pathname);
    if (!match) return new Response('Not found', { status: 404 });
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 });
    }

    // Durable Object storage is restricted to Cloudflare's EU jurisdiction.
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

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ authenticated: false });
    return new Response(null, { status: 101, webSocket: client });
  }

  authenticatedSockets() {
    return this.ctx.getWebSockets().filter((socket) => socket.deserializeAttachment()?.authenticated === true);
  }

  async webSocketMessage(socket, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_CHARS) {
      send(socket, { t: 'error', message: 'Update too large. Paste a smaller screenshot.' });
      return;
    }

    let packet;
    try { packet = JSON.parse(message); } catch { return; }

    const attachment = socket.deserializeAttachment() || {};
    if (!attachment.authenticated) {
      if (packet?.t !== 'auth' || !CAPABILITY_RE.test(packet.token || '')) {
        send(socket, { t: 'error', fatal: true, message: 'Invalid room link or missing room access.' });
        socket.close(4403, 'Room authentication required');
        return;
      }

      if (await this.ctx.storage.get('expired')) {
        send(socket, { t: 'error', fatal: true, message: 'This shared page was deleted or has expired. Create a new page.' });
        socket.close(4404, 'Room expired');
        return;
      }

      const now = Date.now();
      const existingExpiry = await this.ctx.storage.get('expiresAt');
      if (existingExpiry && existingExpiry <= now) {
        await this.ctx.storage.deleteAll();
        await this.ctx.storage.put('expired', true);
        send(socket, { t: 'error', fatal: true, message: 'This shared page has expired. Create a new page.' });
        socket.close(4404, 'Room expired');
        return;
      }

      const suppliedHash = await hashCapability(packet.token);
      let storedHash = await this.ctx.storage.get('authHash');
      if (storedHash && !constantTimeEqual(storedHash, suppliedHash)) {
        send(socket, { t: 'error', fatal: true, message: 'This page link does not match the room credentials.' });
        socket.close(4403, 'Invalid room credentials');
        return;
      }
      if (!storedHash) {
        storedHash = suppliedHash;
        await this.ctx.storage.put('authHash', storedHash);
      }

      const expiresAt = now + TTL_MS;
      const generation = Number(await this.ctx.storage.get('generation')) || 0;
      await this.ctx.storage.put({ expiresAt, generation });
      await this.ctx.storage.setAlarm(expiresAt);
      socket.serializeAttachment({ authenticated: true });

      // Send ready first so a reconnecting client can discard stale local state
      // before applying the current server snapshot.
      send(socket, { t: 'ready', generation, expiresAt, ttlHours: 72 });
      const stored = await this.ctx.storage.list({ prefix: 'update:' });
      for (const [, storedPacket] of stored) send(socket, JSON.parse(storedPacket));
      send(socket, {
        t: 'usage',
        bytesUsed: Number(await this.ctx.storage.get('bytesUsed')) || 0,
        limitBytes: MAX_ROOM_BYTES
      });
      send(socket, { t: 'synced' });
      this.broadcastPresence();
      return;
    }

    if (packet?.t === 'admin') {
      await this.handleAdmin(socket, packet);
      return;
    }

    if (packet?.t !== 'u' || !UPDATE_ID_RE.test(packet.id || '') ||
        !B64URL_RE.test(packet.iv || '') || packet.iv.length !== 16 ||
        !B64URL_RE.test(packet.data || '') || packet.data.length < 22) return;

    const seenKey = `seen:${packet.id}`;
    if (await this.ctx.storage.get(seenKey)) {
      send(socket, { t: 'ack', id: packet.id });
      return;
    }

    const bytesUsed = Number(await this.ctx.storage.get('bytesUsed')) || 0;
    const encodedBytes = new TextEncoder().encode(message).byteLength;
    if (bytesUsed + encodedBytes > MAX_ROOM_BYTES) {
      send(socket, { t: 'usage', bytesUsed, limitBytes: MAX_ROOM_BYTES });
      send(socket, { t: 'error', message: 'This shared page reached its temporary 20 MB limit. Clear content or create a new page link.' });
      return;
    }

    const sequence = (Number(await this.ctx.storage.get('sequence')) || 0) + 1;
    const updateKey = `update:${String(sequence).padStart(10, '0')}`;
    const now = Date.now();
    const expiresAt = now + TTL_MS;
    await this.ctx.storage.put({
      [updateKey]: message,
      [seenKey]: sequence,
      sequence,
      bytesUsed: bytesUsed + encodedBytes,
      expiresAt
    });
    await this.ctx.storage.setAlarm(expiresAt);

    send(socket, { t: 'ack', id: packet.id });
    const usage = {
      t: 'usage',
      bytesUsed: bytesUsed + encodedBytes,
      limitBytes: MAX_ROOM_BYTES
    };
    for (const peer of this.authenticatedSockets()) {
      send(peer, usage);
      if (peer !== socket) send(peer, packet);
    }
  }

  async handleAdmin(socket, packet) {
    if (!UPDATE_ID_RE.test(packet.id || '') || !['clear', 'delete'].includes(packet.action) ||
        !CAPABILITY_RE.test(packet.token || '')) return;

    const storedHash = await this.ctx.storage.get('authHash');
    const suppliedHash = await hashCapability(packet.token);
    if (!storedHash || !constantTimeEqual(storedHash, suppliedHash)) {
      send(socket, { t: 'error', id: packet.id, message: 'You do not have permission to manage this page.' });
      return;
    }

    if (packet.action === 'clear') {
      const generation = (Number(await this.ctx.storage.get('generation')) || 0) + 1;
      const expiresAt = Date.now() + TTL_MS;
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.put({
        authHash: storedHash,
        generation,
        sequence: 0,
        bytesUsed: 0,
        expiresAt
      });
      await this.ctx.storage.setAlarm(expiresAt);
      for (const peer of this.authenticatedSockets()) {
        send(peer, { t: 'clear', generation });
        send(peer, { t: 'usage', bytesUsed: 0, limitBytes: MAX_ROOM_BYTES });
      }
      send(socket, { t: 'admin-ack', id: packet.id, action: 'clear' });
      return;
    }

    send(socket, { t: 'admin-ack', id: packet.id, action: 'delete' });
    for (const peer of this.authenticatedSockets()) {
      send(peer, { t: 'deleted' });
      try { peer.close(4001, 'Shared page deleted'); } catch { /* ignore */ }
    }
    await this.ctx.storage.deleteAll();
    // Keep a small tombstone so the old invite link cannot recreate the room.
    await this.ctx.storage.put('expired', true);
  }

  webSocketClose(socket) {
    if (socket.deserializeAttachment()?.authenticated) this.broadcastPresence();
  }

  webSocketError(socket) {
    if (socket.deserializeAttachment()?.authenticated) this.broadcastPresence();
  }

  broadcastPresence() {
    const peers = this.authenticatedSockets();
    const message = { t: 'presence', count: peers.length };
    for (const peer of peers) send(peer, message);
  }

  async alarm() {
    const expiresAt = await this.ctx.storage.get('expiresAt');
    if (expiresAt && expiresAt > Date.now()) {
      await this.ctx.storage.setAlarm(expiresAt);
      return;
    }

    for (const socket of this.authenticatedSockets()) {
      send(socket, { t: 'expired' });
      try { socket.close(4000, 'This shared page expired after 72 hours of inactivity.'); } catch { /* ignore */ }
    }
    await this.ctx.storage.deleteAll();
    await this.ctx.storage.put('expired', true);
  }
}
