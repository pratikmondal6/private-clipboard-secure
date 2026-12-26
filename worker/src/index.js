const ROOM_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const ITEM_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const TOKEN_HASH_RE = /^[a-f0-9]{64}$/i;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const DEFAULT_ITEM_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ITEM_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_ROOM_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_ROOM_ITEMS = 500;

function responseHeaders(origin) {
  const headers = new Headers({
    "Cache-Control": "no-store, max-age=0",
    "Pragma": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Vary": "Origin"
  });
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Item-Id, X-Meta-Iv, X-Meta-Cipher, X-Data-Iv");
    headers.set("Access-Control-Max-Age", "600");
  }
  return headers;
}
function json(data, status, origin) {
  const headers = responseHeaders(origin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status: status || 200, headers });
}
function fail(message, status, origin) { return json({ error: message }, status || 400, origin); }
function isB64Url(value, exactLength) {
  return typeof value === "string" && value.length <= 8192 && B64URL_RE.test(value) && (!exactLength || value.length === exactLength);
}
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function bearerToken(request) {
  const value = request.headers.get("Authorization") || "";
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(value);
  return match ? match[1] : null;
}
function getConfig(env) {
  const itemTtlHours = Number.parseInt(env.ITEM_TTL_HOURS || "24", 10);
  return {
    maxItemBytes: Math.min(Math.max(Number(env.MAX_ITEM_BYTES) || DEFAULT_MAX_ITEM_BYTES, 1024), DEFAULT_MAX_ITEM_BYTES),
    maxRoomBytes: Math.min(Math.max(Number(env.MAX_ROOM_BYTES) || DEFAULT_MAX_ROOM_BYTES, 1024), DEFAULT_MAX_ROOM_BYTES),
    maxRoomItems: Math.max(1, Math.min(Number(env.MAX_ROOM_ITEMS) || DEFAULT_MAX_ROOM_ITEMS, 1000)),
    itemTtlMs: Math.max(1, Math.min(Number.isFinite(itemTtlHours) ? itemTtlHours : 24, 168)) * 60 * 60 * 1000
  };
}
async function authenticate(request, env, roomId) {
  const token = bearerToken(request);
  if (!token) return { error: "Room access denied.", status: 401 };
  const tokenHash = await sha256Hex(token);
  const room = await env.DB.prepare("SELECT token_hash, expires_at FROM rooms WHERE room_id = ?1").bind(roomId).first();
  if (!room || room.expires_at <= Date.now() || !constantTimeEqual(room.token_hash, tokenHash)) {
    return { error: "Room access denied or the room has expired.", status: 403 };
  }
  return { room };
}
async function createRoom(request, env, origin) {
  let body;
  try { body = await request.json(); } catch { return fail("Invalid JSON body.", 400, origin); }
  const { roomId, tokenHash } = body || {};
  if (!ROOM_ID_RE.test(roomId || "") || !TOKEN_HASH_RE.test(tokenHash || "")) return fail("Invalid room credentials.", 400, origin);
  const now = Date.now();
  const expiresAt = now + getConfig(env).itemTtlMs;
  try {
    await env.DB.prepare("INSERT INTO rooms (room_id, token_hash, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)")
      .bind(roomId, tokenHash.toLowerCase(), now, expiresAt).run();
  } catch {
    return fail("Could not create room. Generate a new room and try again.", 409, origin);
  }
  return json({ ok: true, expiresAt }, 201, origin);
}
async function listItems(env, roomId, origin) {
  const now = Date.now();
  const result = await env.DB.prepare(
    "SELECT item_id, meta_iv, meta_cipher, data_iv, byte_size, created_at, expires_at FROM items WHERE room_id = ?1 AND expires_at > ?2 ORDER BY created_at DESC LIMIT 500"
  ).bind(roomId, now).all();
  const items = (result.results || []).map((item) => ({
    id: item.item_id,
    metaIv: item.meta_iv,
    metaCipher: item.meta_cipher,
    dataIv: item.data_iv,
    size: item.byte_size,
    createdAt: item.created_at,
    expiresAt: item.expires_at
  }));
  return json({ items }, 200, origin);
}
async function uploadItem(request, env, roomId, origin) {
  const cfg = getConfig(env);
  const itemId = request.headers.get("X-Item-Id") || "";
  const metaIv = request.headers.get("X-Meta-Iv") || "";
  const metaCipher = request.headers.get("X-Meta-Cipher") || "";
  const dataIv = request.headers.get("X-Data-Iv") || "";
  if (!ITEM_ID_RE.test(itemId) || !isB64Url(metaIv, 16) || !isB64Url(dataIv, 16) || !isB64Url(metaCipher)) {
    return fail("Invalid encrypted item metadata.", 400, origin);
  }
  let ciphertext;
  try { ciphertext = await request.arrayBuffer(); } catch { return fail("Could not read upload.", 400, origin); }
  const size = ciphertext.byteLength;
  if (size < 16 || size > cfg.maxItemBytes) return fail("File size must be between 1 byte and 20 MB.", 413, origin);
  const counts = await env.DB.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(byte_size), 0) AS total FROM items WHERE room_id = ?1 AND expires_at > ?2")
    .bind(roomId, Date.now()).first();
  if ((counts?.count || 0) >= cfg.maxRoomItems) return fail("This room has reached its item limit.", 413, origin);
  if ((counts?.total || 0) + size > cfg.maxRoomBytes) return fail("This room has reached its storage limit.", 413, origin);
  const now = Date.now();
  const expiresAt = now + cfg.itemTtlMs;
  const objectKey = `rooms/${roomId}/${itemId}`;
  try {
    await env.BLOBS.put(objectKey, ciphertext, { httpMetadata: { contentType: "application/octet-stream", cacheControl: "no-store" } });
    await env.DB.prepare("INSERT INTO items (item_id, room_id, meta_iv, meta_cipher, data_iv, byte_size, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)")
      .bind(itemId, roomId, metaIv, metaCipher, dataIv, size, now, expiresAt).run();
    await env.DB.prepare("UPDATE rooms SET expires_at = ?1 WHERE room_id = ?2").bind(expiresAt, roomId).run();
  } catch {
    await env.BLOBS.delete(objectKey).catch(() => {});
    return fail("Could not save this item.", 500, origin);
  }
  return json({ ok: true, id: itemId, createdAt: now, expiresAt }, 201, origin);
}
async function downloadItem(env, roomId, itemId, origin) {
  const row = await env.DB.prepare("SELECT item_id, expires_at FROM items WHERE room_id = ?1 AND item_id = ?2")
    .bind(roomId, itemId).first();
  if (!row || row.expires_at <= Date.now()) return fail("Item not found or expired.", 404, origin);
  const object = await env.BLOBS.get(`rooms/${roomId}/${itemId}`);
  if (!object) return fail("Encrypted file is no longer available.", 404, origin);
  const headers = responseHeaders(origin);
  headers.set("Content-Type", "application/octet-stream");
  headers.set("Content-Disposition", "attachment; filename=encrypted-item.bin");
  headers.set("Content-Length", String(object.size));
  return new Response(object.body, { status: 200, headers });
}
async function deleteItem(env, roomId, itemId, origin) {
  await env.BLOBS.delete(`rooms/${roomId}/${itemId}`);
  await env.DB.prepare("DELETE FROM items WHERE room_id = ?1 AND item_id = ?2").bind(roomId, itemId).run();
  return json({ ok: true }, 200, origin);
}
async function deleteRoom(env, roomId, origin) {
  const rows = await env.DB.prepare("SELECT item_id FROM items WHERE room_id = ?1").bind(roomId).all();
  const keys = (rows.results || []).map((row) => `rooms/${roomId}/${row.item_id}`);
  for (let i = 0; i < keys.length; i += 100) await env.BLOBS.delete(keys.slice(i, i + 100));
  await env.DB.prepare("DELETE FROM rooms WHERE room_id = ?1").bind(roomId).run();
  return json({ ok: true }, 200, origin);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowedOrigin = env.APP_ORIGIN;
    if (!allowedOrigin || origin !== allowedOrigin) return fail("Origin not allowed.", 403, null);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: responseHeaders(origin) });
    if (request.method === "GET" && url.pathname === "/api/health") return json({ ok: true }, 200, origin);

    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "api") return fail("Not found.", 404, origin);
    if (request.method === "POST" && parts.length === 2 && parts[1] === "rooms") return createRoom(request, env, origin);
    if (parts[1] !== "rooms" || !ROOM_ID_RE.test(parts[2] || "")) return fail("Not found.", 404, origin);

    const roomId = parts[2];
    const auth = await authenticate(request, env, roomId);
    if (auth.error) return fail(auth.error, auth.status, origin);

    if (parts.length === 3 && request.method === "DELETE") return deleteRoom(env, roomId, origin);
    if (parts.length === 4 && parts[3] === "items" && request.method === "GET") return listItems(env, roomId, origin);
    if (parts.length === 4 && parts[3] === "items" && request.method === "POST") return uploadItem(request, env, roomId, origin);
    if (parts.length === 5 && parts[3] === "items" && ITEM_ID_RE.test(parts[4])) {
      const itemId = parts[4];
      if (request.method === "GET") return downloadItem(env, roomId, itemId, origin);
      if (request.method === "DELETE") return deleteItem(env, roomId, itemId, origin);
    }
    return fail("Not found.", 404, origin);
  },

  async scheduled(_controller, env) {
    const now = Date.now();
    const expiredItems = await env.DB.prepare("SELECT room_id, item_id FROM items WHERE expires_at <= ?1 LIMIT 500").bind(now).all();
    const itemRows = expiredItems.results || [];
    for (const row of itemRows) await env.BLOBS.delete(`rooms/${row.room_id}/${row.item_id}`);
    for (const row of itemRows) await env.DB.prepare("DELETE FROM items WHERE room_id = ?1 AND item_id = ?2").bind(row.room_id, row.item_id).run();

    const expiredRooms = await env.DB.prepare("SELECT room_id FROM rooms WHERE expires_at <= ?1 LIMIT 100").bind(now).all();
    for (const room of (expiredRooms.results || [])) {
      const rows = await env.DB.prepare("SELECT item_id FROM items WHERE room_id = ?1").bind(room.room_id).all();
      const keys = (rows.results || []).map((row) => `rooms/${room.room_id}/${row.item_id}`);
      for (let i = 0; i < keys.length; i += 100) await env.BLOBS.delete(keys.slice(i, i + 100));
      await env.DB.prepare("DELETE FROM rooms WHERE room_id = ?1").bind(room.room_id).run();
    }
  }
};
