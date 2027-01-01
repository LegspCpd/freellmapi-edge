/**
 * Tests for the Neon (serverless Postgres) document store (lib/pg-store.js)
 * and the Neon-vs-Blob selection in lib/store.js.
 *
 * `@neondatabase/serverless` is replaced with an in-memory fake shaped after
 * the real driver vendored at
 * cloud-functions/node_modules/@neondatabase/serverless (v1.2.2):
 *
 *   const sql = neon(connectionString, opts?)   // one handle per connection string
 *   const rows = await sql.query(text, [param]) // rows are plain objects by
 *                                               // default (fullResults: false,
 *                                               // arrayMode: false)
 *
 * sql.query() returns a NeonQueryPromise (a thenable, not a Promise), which
 * is why the fake returns thenables too. The bare package name only resolves
 * from cloud-functions/lib, not from test/, so the mock is registered against
 * the driver's resolved file URL.
 *
 * Run: node --experimental-test-module-mocks --test test/pg-store.test.mjs
 */

import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resetStores, memStores } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The driver's package exports split by syntax: `import` -> index.mjs,
// `require` -> index.js. pg-store.js is ESM, so the mock must target the
// ESM entry: resolving with createRequire() would hand back index.js and the
// mock would never apply. The package sits in cloud-functions/node_modules,
// which is not on this test dir's lookup path, hence the explicit file URL.
const DRIVER_URL = pathToFileURL(path.join(
  HERE, '../../cloud-functions/node_modules/@neondatabase/serverless/index.mjs',
)).href;

// ------------------------------------------------------------- fake driver

/** connection url -> Map(`${ns}\u0000${key}` -> { ns, key, value }) */
const databases = new Map();

function tableFor(url) {
  if (!databases.has(url)) databases.set(url, new Map());
  return databases.get(url);
}

function storedValue(url, ns, key) {
  const row = tableFor(url).get(`${ns}\u0000${key}`);
  return row ? row.value : undefined;
}

function rowsIn(url, ns) {
  return [...tableFor(url).values()].filter((r) => r.ns === ns);
}

const fake = {
  connections: [], // { url, opts, queries: [{ text, params, opts }] }
  failNextSetup: null, // Error raised by the next CREATE TABLE
};

function fakeNeon(url, opts) {
  const conn = { url, opts: opts ?? null, queries: [] };
  fake.connections.push(conn);

  const sql = () => {
    throw new Error('pg-store must call sql.query(text, params), not the tagged-template form');
  };
  sql.query = (text, params = [], queryOpts) => {
    conn.queries.push({ text, params: [...params], opts: queryOpts });
    const execute = () => runSql(url, text, params);
    // NeonQueryPromise: thenable, not a native Promise.
    return {
      execute,
      then(onFulfilled, onRejected) { return execute().then(onFulfilled, onRejected); },
      catch(onRejected) { return execute().catch(onRejected); },
      finally(onFinally) { return execute().finally(onFinally); },
    };
  };
  return sql;
}

async function runSql(url, text, params) {
  const q = String(text).replace(/\s+/g, ' ').trim();
  const db = tableFor(url);

  if (/^CREATE TABLE IF NOT EXISTS freellm_documents \(\s*ns TEXT NOT NULL,\s*key TEXT NOT NULL,\s*value TEXT NOT NULL,\s*updated_at TIMESTAMPTZ NOT NULL DEFAULT now\(\),\s*PRIMARY KEY \(ns, key\)\s*\)$/.test(q)) {
    if (fake.failNextSetup) {
      const err = fake.failNextSetup;
      fake.failNextSetup = null;
      throw err;
    }
    return [];
  }

  if (/^INSERT INTO freellm_documents \(ns, key, value, updated_at\) VALUES \(\$1, \$2, \$3, now\(\)\) ON CONFLICT \(ns, key\) DO UPDATE SET value = EXCLUDED\.value, updated_at = now\(\)$/.test(q)) {
    assert.equal(params.length, 3, 'fake neon: INSERT takes (ns, key, value)');
    const [ns, key, value] = params;
    db.set(`${ns}\u0000${key}`, { ns, key, value: String(value) });
    return [];
  }

  if (/^SELECT value FROM freellm_documents WHERE ns = \$1 AND key = \$2$/.test(q)) {
    const [ns, key] = params;
    const row = db.get(`${ns}\u0000${key}`);
    return row ? [{ value: row.value }] : [];
  }

  if (/^DELETE FROM freellm_documents WHERE ns = \$1 AND key = \$2$/.test(q)) {
    const [ns, key] = params;
    db.delete(`${ns}\u0000${key}`);
    return [];
  }

  if (/^SELECT key FROM freellm_documents WHERE ns = \$1 AND left\(key, length\(\$2::text\)\) = \$2::text ORDER BY key LIMIT \$3$/.test(q)) {
    const [ns, prefix, limit] = params;
    const keys = [...db.values()]
      .filter((r) => r.ns === ns && r.key.startsWith(prefix))
      .map((r) => r.key)
      .sort()
      .slice(0, Number(limit));
    return keys.map((key) => ({ key }));
  }

  throw new Error(`fake neon: unsupported SQL: ${q}`);
}

mock.module(DRIVER_URL, { exports: { neon: fakeNeon } });

const { pgStore } = await import('../../cloud-functions/lib/pg-store.js');
const store = await import('../../cloud-functions/lib/store.js');
const {
  NS, configureStorage, storageBackend, authoritativeBackend, coldBackend, storageChain,
  writeToBackend, readFromBackend, _resetStores,
  putRow, getRow, deleteRow, listRows, countRows,
  getConfig, setConfig, deleteConfig,
  incrementCounter, getCounter, probeStorage,
} = store;

let urlSeq = 0;
/** A fresh connection string per test so pg-store's per-URL client cache
 *  never carries a resolved schema setup across tests. */
function freshUrl() {
  urlSeq += 1;
  return `postgresql://user:pw@ep-test-${urlSeq}.us-east-2.aws.neon.tech/testdb?sslmode=require`;
}

beforeEach(() => {
  fake.connections.length = 0;
  fake.failNextSetup = null;
  databases.clear();
  resetStores(_resetStores);
});

// ------------------------------------------------------------ driver surface

test('neon(url) + sql.query(text, params) is the form pg-store uses', async () => {
  const url = freshUrl();
  const s = pgStore(url, 'freellm-config');
  assert.equal(await s.get('missing'), null);

  assert.equal(fake.connections.length, 1, 'one neon() handle per connection string');
  const conn = fake.connections[0];
  assert.equal(conn.url, url);
  assert.equal(conn.opts, null);
  assert.equal(conn.queries.length, 2);
  assert.match(conn.queries[0].text, /^CREATE TABLE IF NOT EXISTS freellm_documents/);
  assert.deepEqual(conn.queries[0].params, []);
  assert.match(conn.queries[1].text, /^SELECT value FROM freellm_documents WHERE ns = \$1 AND key = \$2/);
  assert.deepEqual(conn.queries[1].params, ['freellm-config', 'missing']);
});

test('one neon() handle and one CREATE TABLE per connection string', async () => {
  const url = freshUrl();
  const a = pgStore(url, 'ns-a');
  const b = pgStore(url, 'ns-b');
  await Promise.all([a.set('k', 'A'), b.set('k', 'B')]);
  await a.get('k');

  assert.equal(fake.connections.length, 1);
  const creates = fake.connections[0].queries.filter((q) => /^CREATE TABLE/.test(q.text));
  assert.equal(creates.length, 1);
});

test('a failed schema setup is retried on the next call, never cached', async () => {
  const url = freshUrl();
  const s = pgStore(url, 'freellm-config');
  fake.failNextSetup = new Error('neon unavailable');

  await assert.rejects(() => s.get('k'), /neon unavailable/);
  const conn = fake.connections[0];
  assert.equal(conn.queries.filter((q) => /^CREATE TABLE/.test(q.text)).length, 1);
  assert.equal(conn.queries.filter((q) => /^SELECT value/.test(q.text)).length, 0,
    'no query runs before schema setup succeeds');

  assert.equal(await s.get('k'), null);
  assert.equal(conn.queries.filter((q) => /^CREATE TABLE/.test(q.text)).length, 2);
  await s.set('k', 'v');
  assert.equal(conn.queries.filter((q) => /^CREATE TABLE/.test(q.text)).length, 2,
    'setup is cached once it succeeds');
});

// ------------------------------------------------------------------ pgStore

test('get returns null for a missing key and the stored text otherwise', async () => {
  const url = freshUrl();
  const s = pgStore(url, 'freellm-state');

  assert.equal(await s.get('counter/x'), null);
  await s.set('counter/x', '7');
  assert.equal(await s.get('counter/x'), '7');
  assert.equal(await s.get('counter/x', { type: 'text' }), '7');
  assert.equal(storedValue(url, 'freellm-state', 'counter/x'), '7');

  await s.set('counter/x', '8');
  assert.equal(await s.get('counter/x'), '8');
  assert.equal(rowsIn(url, 'freellm-state').length, 1, 'set replaces the existing row');
});

test('setJSON stores JSON and get({ type: "json" }) parses it', async () => {
  const url = freshUrl();
  const s = pgStore(url, 'freellm-config');
  const doc = { name: 'edge', nested: { list: [1, true, null, 'x'] }, empty: {} };

  await s.setJSON('settings/main', doc);
  assert.deepEqual(await s.get('settings/main', { type: 'json' }), doc);
  assert.equal(await s.get('settings/main'), JSON.stringify(doc),
    'default read returns the stored text');
  assert.equal(storedValue(url, 'freellm-config', 'settings/main'), JSON.stringify(doc));
  assert.equal(await s.get('settings/missing', { type: 'json' }), null);
});

test('set JSON-encodes non-string values', async () => {
  const url = freshUrl();
  const s = pgStore(url, 'freellm-config');

  await s.set('obj', { a: [1, 2] });
  assert.equal(storedValue(url, 'freellm-config', 'obj'), '{"a":[1,2]}');
  assert.deepEqual(await s.get('obj', { type: 'json' }), { a: [1, 2] });
});

test('delete removes only the addressed key and tolerates missing keys', async () => {
  const url = freshUrl();
  const s = pgStore(url, 'freellm-config');
  const other = pgStore(url, 'freellm-state');

  await s.set('a', '1');
  await s.set('b', '2');
  await other.set('a', 'other');

  await s.delete('a');
  assert.equal(await s.get('a'), null);
  assert.equal(await s.get('b'), '2');
  assert.equal(await other.get('a'), 'other');

  await s.delete('does-not-exist');
  assert.equal(await s.get('b'), '2');
});

test('list filters by namespace and prefix and returns Blob-shaped blobs', async () => {
  const url = freshUrl();
  const s = pgStore(url, 'freellm-requests');
  const other = pgStore(url, 'freellm-keys');
  for (const key of ['beta/2', 'alpha.json', 'beta/10', 'gamma/1', 'beta/1']) {
    await s.set(key, key);
  }
  await other.set('beta/other', 'x');

  const res = await s.list({ prefix: 'beta/' });
  assert.deepEqual(res, {
    blobs: [
      { key: 'beta/1', etag: '' },
      { key: 'beta/10', etag: '' },
      { key: 'beta/2', etag: '' },
    ],
    directories: [],
  });

  const all = await s.list();
  assert.deepEqual(all.blobs.map((b) => b.key), ['alpha.json', 'beta/1', 'beta/10', 'beta/2', 'gamma/1']);
  assert.deepEqual(await s.list({ prefix: 'zzz/' }), { blobs: [], directories: [] });
});

test('list honors limit and clamps it to 1..1000', async () => {
  const url = freshUrl();
  const s = pgStore(url, 'freellm-requests');
  for (let i = 1; i <= 5; i += 1) {
    await s.set(`req/${String(i).padStart(2, '0')}.json`, String(i));
  }
  const conn = fake.connections[0];
  const lastParams = () => conn.queries[conn.queries.length - 1].params;

  const two = await s.list({ prefix: 'req/', limit: 2 });
  assert.deepEqual(two.blobs.map((b) => b.key), ['req/01.json', 'req/02.json']);
  assert.deepEqual(lastParams(), ['freellm-requests', 'req/', 2]);

  const clampedLow = await s.list({ prefix: 'req/', limit: -4 });
  assert.deepEqual(clampedLow.blobs.map((b) => b.key), ['req/01.json']);
  assert.equal(lastParams()[2], 1);

  const clampedHigh = await s.list({ prefix: 'req/', limit: 5000 });
  assert.equal(clampedHigh.blobs.length, 5);
  assert.equal(lastParams()[2], 1000);
});

// ----------------------------------------------------- DATABASE_URL switch

test('configureStorage: no DATABASE_URL selects Blob', async () => {
  configureStorage({});
  assert.equal(storageBackend(), 'blob');

  await putRow(NS.config, 'blob-row', { backend: 'blob' });
  assert.equal(memStores.get(NS.config).get('blob-row.json'), '{"backend":"blob"}');
  assert.deepEqual(await getRow(NS.config, 'blob-row'), { backend: 'blob' });
  assert.equal(fake.connections.length, 0, 'no Neon client is created without DATABASE_URL');

  configureStorage({ DATABASE_URL: '   ' });
  assert.equal(storageBackend(), 'blob', 'whitespace-only DATABASE_URL counts as unset');

  configureStorage(undefined);
  assert.equal(storageBackend(), 'blob');
});

test('DATABASE_URL makes Neon the cold backup while Blob stays the hot store', async () => {
  const url = freshUrl();
  configureStorage({});
  await putRow(NS.config, 'blob-row', { backend: 'blob' });

  configureStorage({ DATABASE_URL: `  ${url}  ` });
  assert.equal(storageBackend(), 'blob', 'requests stay on the edge store');
  assert.deepEqual(storageChain(), ['blob', 'neon']);
  assert.equal(coldBackend(), 'neon');
  assert.equal(fake.connections.length, 0, 'no Neon connection until the backup job runs');

  // A normal write never touches Neon: that is what kept burning the quota.
  await putRow(NS.config, 'hot-row', { backend: 'hot' });
  assert.equal(fake.connections.length, 0, 'the request path does not talk to Neon');
  assert.deepEqual(await getRow(NS.config, 'hot-row'), { backend: 'hot' });

  // The backup job writes the Neon copy explicitly.
  await writeToBackend('neon', NS.config, 'hot-row.json', { backend: 'hot' });
  assert.equal(fake.connections.length, 1);
  assert.equal(fake.connections[0].url, url, 'DATABASE_URL is trimmed before neon()');
  assert.equal(storedValue(url, NS.config, 'hot-row.json'), '{"backend":"hot"}');

  configureStorage({ DATABASE_URL: '' });
  assert.equal(coldBackend(), null);
  assert.deepEqual(storageChain(), ['blob']);
});

test('configureStorage: changing DATABASE_URL drops cached stores for the old database', async () => {
  const urlA = freshUrl();
  const urlB = freshUrl();

  configureStorage({ DATABASE_URL: urlA });
  await writeToBackend('neon', NS.state, 'switch.json', { n: 1 });
  assert.equal(storedValue(urlA, NS.state, 'switch.json'), '{"n":1}');

  configureStorage({ DATABASE_URL: urlB });
  assert.equal(coldBackend(), 'neon');
  assert.equal(await readFromBackend('neon', NS.state, 'switch'), null, 'the new database starts empty');

  await writeToBackend('neon', NS.state, 'switch.json', { n: 2 });
  assert.equal(storedValue(urlB, NS.state, 'switch.json'), '{"n":2}');
  assert.equal(storedValue(urlA, NS.state, 'switch.json'), '{"n":1}');

  const urls = fake.connections.map((c) => c.url).sort();
  assert.deepEqual(urls, [urlA, urlB].sort());
});

test('the Neon backup job pushes only on change, skips while unchanged, and pulls a restored backup', async () => {
  const url = freshUrl();
  const env = { DATABASE_URL: url, EDGEONE_TOKEN_SECRET: 'a'.repeat(64), NO_PROXY: '127.0.0.1,localhost' };
  configureStorage(env);
  const legacy = await import('../../cloud-functions/lib/legacy-app.js');
  const { openDb } = await import('../../cloud-functions/lib/sqlite.js');
  await legacy._resetRuntime();
  try {
    await legacy.ensureRuntime(env);
    const snapshotKey = 'db/snapshot:v1';

    // First run: the boot image (with the recorded encryption key) is pushed,
    // and the pull timestamp is recorded.
    const first = await legacy.syncColdBackup(env);
    assert.equal(first.pushed, true);
    const pushed = JSON.parse(storedValue(url, 'freellm-config', snapshotKey));
    assert.equal(pushed.rev, first.rev);
    assert.equal(pushed.gz, 1, 'the cold backup stores the image gzip-compressed');
    assert.ok(pushed.b64.length > 1000);
    const stateAfterFirst = await getConfig('jobs/neon-sync', env);
    assert.ok(stateAfterFirst.lastMetaCheckMs > 0, 'the meta check is recorded');
    assert.equal(stateAfterFirst.rev, first.rev, 'the pushed rev is recorded');
    assert.equal(JSON.parse(storedValue(url, 'freellm-config', 'db/snapshot-meta')).rev, first.rev);

    // Nothing changed since: the job costs one tiny meta read — no image read,
    // no write.
    const queriesBefore = fake.connections[0].queries.length;
    const second = await legacy.syncColdBackup(env);
    assert.equal(second.pushed, false);
    assert.equal(second.external, false);
    const extra = fake.connections[0].queries.slice(queriesBefore);
    assert.equal(extra.length, 1, 'an unchanged backup costs exactly one small query');
    assert.deepEqual(extra[0].params, ['freellm-config', 'db/snapshot-meta']);
    assert.equal(extra[0].text.startsWith('SELECT'), true);

    // A cold start with an edge copy on hand never queries Neon at all.
    await legacy._resetRuntime();
    await legacy.ensureRuntime(env);
    assert.equal(fake.connections[0].queries.length, queriesBefore + 1, 'boot answers from the edge copy');

    // A local change is pushed at the next hourly slot, with the edge rev.
    await setConfig('jobs/neon-sync', { ...(await getConfig('jobs/neon-sync', env)), lastPushMs: 0 }, env);
    legacy._markDirty();
    const third = await legacy.syncColdBackup(env);
    assert.equal(third.pushed, true);
    assert.equal(JSON.parse(storedValue(url, 'freellm-config', snapshotKey)).rev, third.rev);

    // A restored Neon backup (rows only it has) merges in on the next pull
    // without dropping the local row added after the restore.
    const rt = await legacy.ensureRuntime(env);
    rt.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('local_row', 'kept')").run();
    const copy = await openDb(rt.db.export());
    copy.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('restored_row', 'from-neon')").run();
    await writeToBackend('neon', 'freellm-config', snapshotKey, {
      b64: Buffer.from(copy.export()).toString('base64'), rev: 9, bytes: 0, at: new Date().toISOString(),
    });
    await writeToBackend('neon', 'freellm-config', 'db/snapshot-meta', { rev: 9, at: new Date().toISOString() });
    await setConfig('jobs/neon-sync', { ...(await getConfig('jobs/neon-sync', env)), lastPushMs: 0 }, env);

    const fourth = await legacy.syncColdBackup(env);
    assert.equal(fourth.external, true, 'a replaced backup is detected from its meta');
    assert.equal(fourth.pulled, 1);
    assert.equal(rt.db.prepare("SELECT value FROM settings WHERE key = 'restored_row'").get().value, 'from-neon');
    assert.equal(rt.db.prepare("SELECT value FROM settings WHERE key = 'local_row'").get().value, 'kept');
    assert.equal(fourth.pushed, true, 'the merged image goes back to Neon');
  } finally {
    await legacy._resetRuntime();
  }
});

test('store.js documents, counters and probe round-trip through the hot store', async () => {
  const url = freshUrl();
  const env = { DATABASE_URL: url };
  configureStorage(env);

  await setConfig('site', { name: 'freellmapi' }, env);
  assert.deepEqual(await getConfig('site', env), { name: 'freellmapi' });
  await deleteConfig('site', env);
  assert.equal(await getConfig('site', env), null);

  assert.equal(await incrementCounter('hits', 2), 2);
  assert.equal(await incrementCounter('hits'), 3);
  assert.equal(await getCounter('hits'), 3);
  assert.equal(fake.connections.length, 0, 'none of that touched Neon');

  assert.equal(await deleteRow(NS.state, 'missing'), undefined);

  const report = await probeStorage(env);
  assert.equal(report.backend, 'blob');
  assert.equal(report.blob, 'ok');
  assert.equal(fake.connections.length, 0, 'the probe stays on the hot store too');
});
