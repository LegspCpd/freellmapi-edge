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

test('KV joins the chain as a cache, never as the record', async () => {
  const kv = fakeKv();
  const env = { KV: kv };
  await store.configureStorage(env);

  assert.equal(store.authoritativeBackend(), 'blob', 'Blob owns the data when there is no DATABASE_URL');
  assert.deepEqual(store.storageChain(), ['blob', 'kv']);
  assert.equal(store.kvStatus(env), 'bound');
  assert.equal(store.storageMode(), 'primary');

  // Writes go to the authoritative store and are mirrored into the cache.
  await store.setConfig('hello', { a: 1 }, env);
  assert.deepEqual(await store.getConfig('hello', env), { a: 1 });
  await new Promise((r) => setTimeout(r, 20));
  const mirrored = [...kv.data.entries()].filter(([k]) => k.includes('hello'));
  assert.ok(mirrored.length > 0, 'the KV cache received the mirrored document');
});

test('when the authoritative store fails, reads come from the cache and writes are refused', async () => {
  const kv = fakeKv();
  // DATABASE_URL points at a host that cannot be reached: Neon is
  // authoritative and always throws.
  const env = { DATABASE_URL: 'postgresql://user:pass@127.0.0.1:1/none', KV: kv };
  await store.configureStorage(env);
  assert.equal(store.authoritativeBackend(), 'neon');
  assert.deepEqual(store.storageChain(), ['neon', 'blob', 'kv']);

  // A write must fail rather than land in a cache and become the new truth.
  await assert.rejects(() => store.setConfig('snapshot', { rev: 99 }, env));
  assert.equal(store.storageMode(), 'cache-read-only');

  // Seed the cache the way a previous successful mirror would have, then read
  // it back while the primary is down.
  const { encodeKvKey } = await import('../../cloud-functions/lib/kv-store.js');
  kv.data.set(encodeKvKey(`${store.NS.config}/snapshot`), JSON.stringify({ rev: 7 }));
  assert.deepEqual(await store.getConfig('snapshot', env), { rev: 7 });
  assert.equal(store.storageMode(), 'cache-read-only');

  const probe = await store.probeStorage(env);
  assert.equal(probe.mode, 'cache-read-only');
  assert.equal(probe.blob, 'read-only');
});
