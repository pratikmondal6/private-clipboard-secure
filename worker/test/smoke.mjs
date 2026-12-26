import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import worker, { LiveRoom } from '../src/index.js';

globalThis.crypto ??= webcrypto;

const health = await worker.fetch(new Request('https://example.workers.dev/api/health', {
  headers: { Origin: 'https://pratikmondal6.github.io' }
}), { APP_ORIGIN: 'https://pratikmondal6.github.io' });
assert.equal(health.status, 200);
assert.deepEqual(await health.json(), {
  ok: true,
  service: 'live-shared-note',
  roomTtlHours: 72
});

const forbidden = await worker.fetch(new Request('https://example.workers.dev/api/health', {
  headers: { Origin: 'https://attacker.example' }
}), { APP_ORIGIN: 'https://pratikmondal6.github.io' });
assert.equal(forbidden.status, 403);

class FakeStorage {
  constructor() { this.values = new Map(); this.alarmAt = null; }
  async get(key) { return this.values.get(key); }
  async put(key, value) {
    if (typeof key === 'object' && key !== null) {
      for (const [entryKey, entryValue] of Object.entries(key)) this.values.set(entryKey, entryValue);
      return;
    }
    this.values.set(key, value);
  }
  async deleteAll() { this.values.clear(); }
  async list({ prefix = '' } = {}) {
    return new Map([...this.values.entries()].filter(([key]) => key.startsWith(prefix)));
  }
  async setAlarm(timestamp) { this.alarmAt = timestamp; }
}

class FakeSocket {
  constructor() { this.sent = []; this.attachment = {}; this.closed = null; }
  send(value) { this.sent.push(JSON.parse(value)); }
  close(code, reason) { this.closed = { code, reason }; }
  serializeAttachment(value) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  last(type) { return [...this.sent].reverse().find((item) => item.t === type); }
}

const storage = new FakeStorage();
const sockets = [];
const ctx = { storage, getWebSockets: () => sockets };
const room = new LiveRoom(ctx, {});
const capability = 'A'.repeat(43);
const unauthenticated = new FakeSocket();
sockets.push(unauthenticated);
await room.webSocketMessage(unauthenticated, JSON.stringify({
  t: 'u', id: 'H'.repeat(32), iv: 'I'.repeat(16), data: 'J'.repeat(22)
}));
assert.equal(unauthenticated.closed?.code, 4403);

const first = new FakeSocket();
sockets.push(first);

await room.webSocketMessage(first, JSON.stringify({ t: 'auth', token: capability }));
assert.equal(first.attachment.authenticated, true);
assert.equal(first.last('ready')?.generation, 0);
assert.equal(first.last('usage')?.bytesUsed, 0);
assert.equal(first.last('usage')?.limitBytes, 20 * 1024 * 1024);
const expiresAt = await storage.get('expiresAt');
assert.ok(expiresAt >= Date.now() + 71 * 60 * 60 * 1000);
assert.ok(expiresAt <= Date.now() + 73 * 60 * 60 * 1000);
assert.equal(storage.alarmAt, expiresAt);

const update = { t: 'u', id: 'C'.repeat(32), iv: 'D'.repeat(16), data: 'E'.repeat(22) };
await room.webSocketMessage(first, JSON.stringify(update));
assert.equal(first.last('ack')?.id, update.id);
assert.equal((await storage.list({ prefix: 'update:' })).size, 1);
assert.ok(first.last('usage')?.bytesUsed > 0);

const second = new FakeSocket();
sockets.push(second);
await room.webSocketMessage(second, JSON.stringify({ t: 'auth', token: capability }));
assert.equal(second.last('ready')?.generation, 0);
assert.equal(second.last('u')?.id, update.id);
assert.equal(second.last('usage')?.bytesUsed, first.last('usage')?.bytesUsed);

// A write that would exceed the per-room cap is rejected and returns the
// latest usage so the frontend can show the limit warning.
await storage.put('bytesUsed', 20 * 1024 * 1024 - 1);
await room.webSocketMessage(first, JSON.stringify({
  t: 'u', id: 'K'.repeat(32), iv: 'L'.repeat(16), data: 'M'.repeat(64)
}));
assert.equal(first.last('usage')?.bytesUsed, 20 * 1024 * 1024 - 1);
assert.match(first.last('error')?.message || '', /20 MB limit/);

await room.webSocketMessage(first, JSON.stringify({
  t: 'admin', id: 'F'.repeat(32), action: 'clear', token: capability
}));
assert.equal(first.last('admin-ack')?.action, 'clear');
assert.equal(first.last('clear')?.generation, 1);
assert.equal(second.last('clear')?.generation, 1);
assert.equal((await storage.list({ prefix: 'update:' })).size, 0);
assert.equal(await storage.get('generation'), 1);
assert.equal(first.last('usage')?.bytesUsed, 0);
assert.equal(second.last('usage')?.bytesUsed, 0);
assert.equal(await storage.get('authHash') !== undefined, true);

const wrong = new FakeSocket();
sockets.push(wrong);
await room.webSocketMessage(wrong, JSON.stringify({ t: 'auth', token: 'B'.repeat(43) }));
assert.equal(wrong.closed?.code, 4403);
assert.equal(wrong.last('error')?.fatal, true);

await room.webSocketMessage(first, JSON.stringify({
  t: 'admin', id: 'G'.repeat(32), action: 'delete', token: capability
}));
assert.equal(first.last('admin-ack')?.action, 'delete');
assert.equal(first.last('deleted')?.t, 'deleted');
assert.equal(second.last('deleted')?.t, 'deleted');
assert.equal(await storage.get('expired'), true);
assert.equal((await storage.list({ prefix: 'update:' })).size, 0);

const resurrect = new FakeSocket();
sockets.push(resurrect);
await room.webSocketMessage(resurrect, JSON.stringify({ t: 'auth', token: capability }));
assert.equal(resurrect.closed?.code, 4404);
assert.equal(resurrect.last('error')?.fatal, true);

assert.equal(typeof LiveRoom, 'function');
console.log('PASS: health, origin restriction, 72-hour expiry, room authentication, per-room usage reporting, sync storage, clear-all, delete-room tombstone');
