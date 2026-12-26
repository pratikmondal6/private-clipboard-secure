import assert from 'node:assert/strict';
import worker, { LiveRoom } from '../src/index.js';

const health = await worker.fetch(new Request('https://example.workers.dev/api/health', {
  headers: { Origin: 'https://pratikmondal6.github.io' }
}), { APP_ORIGIN: 'https://pratikmondal6.github.io' });
assert.equal(health.status, 200);
assert.deepEqual(await health.json(), { ok: true, service: 'live-shared-note' });

const forbidden = await worker.fetch(new Request('https://example.workers.dev/api/health', {
  headers: { Origin: 'https://attacker.example' }
}), { APP_ORIGIN: 'https://pratikmondal6.github.io' });
assert.equal(forbidden.status, 403);
assert.equal(typeof LiveRoom, 'function');
console.log('PASS: health endpoint, origin restriction, Durable Object export');
