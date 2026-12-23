/**
 * The KV storage backend.
 *
 * EdgeOne exposes a bound KV namespace as a global (or on `context.env`) with
 * `get`/`put`/`delete`/`list`; these tests bind a fake one and drive the real
 * store API through it, including the key escaping (KV keys allow letters,
 * digits and underscores only) and the fallback when a binding is unusable.
 *
 * Run: node --experimental-test-module-mocks --test test/kv-store.test.mjs
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetStores } from './harness.mjs';

const store = await import('../../cloud-functions/lib/store.js');
const { encodeKvKey } = await import('../../cloud-functions/lib/kv-store.js');

function fakeKv({ failProbe = false, pageSize = 256 } = {}) {
  const data = new Map();
  return {
    data,
    async get(key, type) {
      const raw = data.get(key);
      if (raw === undefined) return null;
      const kind = typeof type === 'string' ? type : type && type.type;
      return kind === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value) {
      if (failProbe && key.startsWith('freellm_probe_')) throw new Error('KV unavailable in Node Functions');
      data.set(key, String(value));
    },
    async delete(key) { data.delete(key); },
    async list({ prefix = '', limit = pageSize, cursor } = {}) {
      const all = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? all.indexOf(cursor) + 1 : 0;
      const slice = all.slice(start, start + Math.min(limit, pageSize));
      const last = slice.at(-1);
      return { complete: start + slice.length >= all.length, cursor: last ?? null, keys: slice.map((name) => ({ name })) };
    },
  };
}

beforeEach(() => {
  resetStores(store._resetStores);
});

test('kv keys are escaped into the KV alphabet and keep their prefix', () => {
  assert.equal(encodeKvKey('req/2026/12/23/123-abc.json'), 'req_002f2026_002f12_002f23_002f123_002dabc_002ejson');
  assert.equal(encodeKvKey('db/snapshot:v1'), 'db_002fsnapshot_003av1');
  const prefix = encodeKvKey('freellm-requests/req/2026/12/23/');
  assert.ok(encodeKvKey('freellm-requests/req/2026/12/23/1.json').startsWith(prefix));
});

test('KV is picked over Blob and serves documents and rows', async () => {
  const kv = fakeKv();
  const env = { KV: kv };
  await store.configureStorage(env);
  assert.equal(store.storageBackend(), 'kv');
  assert.equal(store.kvStatus(env), 'bound');

  await store.setConfig('hello', { a: 1 }, env);
  assert.deepEqual(await store.getConfig('hello', env), { a: 1 });

  await store.putRow(store.NS.keys, 'k1', { id: 1, label: 'groq' });
  await store.putRow(store.NS.keys, 'k2', { id: 2, label: 'kilo' });
  assert.deepEqual(await store.getRow(store.NS.keys, 'k1'), { id: 1, label: 'groq' });
  const rows = await store.listRows(store.NS.keys, { limit: 10 });
  assert.equal(rows.length, 2);
  await store.deleteRow(store.NS.keys, 'k1');
  assert.equal(await store.getRow(store.NS.keys, 'k1'), null);

  assert.equal(await store.incrementCounter('hits', 2), 2);
  assert.equal(await store.getCounter('hits'), 2);

  const probe = await store.probeStorage(env);
  assert.equal(probe.backend, 'kv');
  assert.equal(probe.blob, 'ok');
});

test('a binding that cannot be used falls back to Blob instead of breaking', async () => {
  const env = { KV: fakeKv({ failProbe: true }) };
  await store.configureStorage(env);
  assert.equal(store.storageBackend(), 'blob');
  assert.equal(store.kvStatus(env), 'not-bound');

  // The Blob harness still serves the store.
  await store.setConfig('fallback', { ok: true }, env);
  assert.deepEqual(await store.getConfig('fallback', env), { ok: true });
});

test('a failing primary fails over to the next backend in the chain', async () => {
  const kv = fakeKv();
  // DATABASE_URL points at a host that cannot be reached: every Neon call
  // throws, so the store must mark it down and serve from KV instead.
  const env = { DATABASE_URL: 'postgresql://user:pass@127.0.0.1:1/none', KV: kv };
  await store.configureStorage(env);
  assert.deepEqual(store.storageChain(), ['neon', 'kv', 'blob']);

  await store.setConfig('failover', { served: 'kv' }, env);
  assert.deepEqual(await store.getConfig('failover', env), { served: 'kv' });
  assert.equal(store.storageBackend(), 'kv', 'neon is marked down after the first failure');

  const probe = await store.probeStorage(env);
  assert.equal(probe.backend, 'kv');
  assert.ok(probe.down.includes('neon'));
});

test('the database image never moves between backends during failover', async () => {
  const kv = fakeKv();
  // Neon is dead from the start: the snapshot is served by KV and must keep
  // being written to KV, never to a different store.
  const env = { DATABASE_URL: 'postgresql://user:pass@127.0.0.1:1/none', KV: kv };
  await store.configureStorage(env);

  await store.setConfig('db/snapshot:v1', { b64: 'newer', rev: 5 }, env);  // first write: no pin yet
  const read = await store.getConfig('db/snapshot:v1', env);
  assert.deepEqual(read, { b64: 'newer', rev: 5 });

  // A second write after the read must land in the same backend the read came
  // from (KV), even if the chain would now prefer something else.
  await store.setConfig('db/snapshot:v1', { b64: 'newer', rev: 6 }, env);
  const probe = await store.probeStorage(env);
  const pinnedSnapshot = probe.pinned.find((p) => p.key === 'freellm-config:db/snapshot:v1');
  assert.ok(pinnedSnapshot, 'snapshot is pinned after its first read');
  assert.equal(pinnedSnapshot.backend, 'kv');
  assert.equal((await store.getConfig('db/snapshot:v1', env)).rev, 6);
});
