/**
 * Tests for the full port of the original server (lib/legacy-app.js,
 * lib/sqlite.js, lib/express-bridge.js, lib/original-app.mjs).
 *
 * The first attempt at this port hand-wrote a small subset of the dashboard
 * API and answered the rest with empty payloads. These tests cover the real
 * thing: the ORIGINAL Express backend from server/src, bundled verbatim by
 * build/bundle-original.js, running on the sql.js `Db` against the platform
 * store, driven through the real `onRequest` entry.
 *
 * Run: node --experimental-test-module-mocks --test test/legacy-app.test.mjs
 */

import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { resetStores } from './harness.mjs';
import { deriveToken } from '../../cloud-functions/lib/auth.js';

const { handleRequest: onRequest } = await import('../../cloud-functions/lib/handler.js');
const { _resetStores } = await import('../../cloud-functions/lib/store.js');
const { setConfig } = await import('../../cloud-functions/lib/store.js');
const { openDb } = await import('../../cloud-functions/lib/sqlite.js');
const legacy = await import('../../cloud-functions/lib/legacy-app.js');

const SECRET = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const TOKEN = deriveToken(SECRET);

// A fake upstream the ported router can reach (custom provider).
const upstreamLog = [];
const upstream = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    upstreamLog.push({ url: req.url, auth: req.headers.authorization, model: body.model });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-up', object: 'chat.completion', model: body.model ?? 'probe/echo',
      choices: [{ index: 0, message: { role: 'assistant', content: 'up:ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }));
  });
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const UP_BASE = `http://127.0.0.1:${upstream.address().port}/v1`;

after(async () => {
  await legacy._resetRuntime();
  upstream.close();
});

beforeEach(() => {
  resetStores(_resetStores);
  legacy._markDirty(); // a fresh store starts with no snapshot image
});

async function resetAll() {
  await legacy._resetRuntime();
  resetStores(_resetStores);
  // Mark every maintenance job as just-run so the first legacy request in a
  // test does not fire the 6-hour catalog sync over the network.
  const names = ['health', 'cooldown-probe', 'model-probe', 'custom-model-sync', 'builtin-discovery', 'catalog-sync', 'retention'];
  const last = {};
  for (const n of names) last[n] = Date.now();
  await setConfig('jobs/last-run', last, {});
}

function makeEnv(extra = {}) {
  return {
    EDGEONE_TOKEN_SECRET: SECRET,
    NO_PROXY: '127.0.0.1,localhost',
    // Fresh database per test: resetAll() drops the in-memory runtime, and a
    // cleared snapshot makes the next boot run the migrations again.
    ...extra,
  };
}

// Credentials per surface, same rule as the other suites: a session JWT for
// the dashboard, the ported app's unified key for the wire surfaces.
const WIRE_RE = /^\/(v1|v1beta|mcp)(\/|$)/;

async function signIn(env) {
  const res = await onRequest({
    request: new Request('https://gw.example.com/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: env.EDGEONE_LOGIN_EMAIL || 'operator@edgeone', password: env.EDGEONE_LOGIN_PASSWORD || TOKEN }),
    }),
    env,
    waitUntil() {},
    clientIp: '203.0.113.9',
  });
  try { return (await res.json()).token || null; } catch { return null; }
}

async function credentialFor(path, env) {
  if (WIRE_RE.test(path)) {
    await legacy.ensureRuntime(env);
    return legacy._unifiedApiKey(env);
  }
  if (path.startsWith('/api/')) return signIn(env);
  return null;
}

async function call(method, path, { body, token, env = makeEnv(), headers = {} } = {}) {
  const credential = token === undefined ? await credentialFor(path, env) : token;
  const h = new Headers(headers);
  if (credential) h.set('authorization', `Bearer ${credential}`);
  if (body !== undefined) h.set('content-type', 'application/json');
  const waits = [];
  const res = await onRequest({
    request: new Request(`https://gw.example.com${path}`, {
      method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    waitUntil: (p) => waits.push(p),
    clientIp: '203.0.113.9',
  });
  const text = await res.text();
  for (const p of waits) await p;
  let json = null;
  try { json = JSON.parse(text); } catch { /* SSE / HTML */ }
  return { status: res.status, headers: res.headers, text, json };
}

// ------------------------------------------------------------ sql.js Db

test('sqlite adapter: positional and named params, rowid, nested transactions', async () => {
  const db = await openDb();
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, n INTEGER)');
  const ins = db.prepare('INSERT INTO t (name, n) VALUES (?, ?)');
  const r1 = ins.run('a', 1);
  assert.equal(r1.lastInsertRowid, 1);
  assert.equal(r1.changes, 1);
  const named = db.prepare('INSERT INTO t (name, n) VALUES (@name, @n)');
  named.run({ name: 'b', n: true }); // boolean binds as 1
  assert.deepEqual(db.prepare('SELECT name, n FROM t ORDER BY id').all(), [{ name: 'a', n: 1 }, { name: 'b', n: 1 }]);
  assert.deepEqual(db.prepare('SELECT name FROM t WHERE id = ?').get(2), { name: 'b' });

  // Nested transactions (better-sqlite3's SAVEPOINT behaviour).
  const outer = db.transaction(() => {
    db.prepare('INSERT INTO t (name, n) VALUES (?, ?)').run('outer', 0);
    const inner = db.transaction(() => {
      db.prepare('INSERT INTO t (name, n) VALUES (?, ?)').run('inner', 0);
      throw new Error('rollback inner only');
    });
    assert.throws(() => inner(), /rollback inner only/);
  });
  outer();
  const names = db.prepare('SELECT name FROM t ORDER BY id').all().map((r) => r.name);
  assert.deepEqual(names, ['a', 'b', 'outer'], 'inner rolled back, outer kept');
});

// ------------------------------------------------------- ported original boot

test('the original backend boots and its migrations create the full schema', async () => {
  await resetAll();
  const rt = await legacy.ensureRuntime(makeEnv());
  assert.equal(rt.fresh, true);
  const tables = rt.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
  for (const expected of ['models', 'api_keys', 'requests', 'profiles', 'profile_models', 'fallback_config', 'settings', 'sessions', 'users', 'migrations']) {
    assert.ok(tables.includes(expected), `table ${expected}`);
  }
  const migrations = rt.db.prepare('SELECT COUNT(*) AS n FROM migrations').get().n;
  assert.ok(migrations >= 64, `ran ${migrations} migrations`);
  const models = rt.db.prepare('SELECT COUNT(*) AS n FROM models').get().n;
  assert.ok(models >= 100, `seeded catalog (${models} models)`);
  assert.ok(legacy.runtimeStatus().state === 'ready');
});

test('ported endpoints answer through onRequest with the real shapes', async () => {
  await resetAll();
  const env = makeEnv();

  const media = await call('GET', '/api/media', { env });
  assert.equal(media.status, 200);
  assert.ok(Array.isArray(media.json.models), 'media models list');

  const embeddings = await call('GET', '/api/embeddings', { env });
  assert.equal(embeddings.status, 200);
  assert.ok(Array.isArray(embeddings.json.families));

  const decisions = await call('GET', '/api/decisions/models', { env });
  assert.equal(decisions.status, 200);
  assert.ok(Array.isArray(decisions.json));

  const backups = await call('GET', '/api/backups/tables', { env });
  assert.equal(backups.status, 200);
  assert.ok(backups.json.tables.includes('api_keys'));

  const cache = await call('GET', '/api/cache/stats', { env });
  assert.equal(cache.status, 200);
  assert.equal(typeof cache.json.enabled, 'boolean');

  const search = await call('GET', '/api/search/status', { env });
  assert.equal(search.status, 200);
  assert.ok(Array.isArray(search.json.engines));

  const docs = await call('GET', '/v1/docs', { env });
  assert.equal(docs.status, 200);
  assert.match(docs.headers.get('content-type'), /text\/html/);

  const openapi = await call('GET', '/v1/openapi.json', { env });
  assert.equal(openapi.status, 200);
  assert.equal(openapi.json.openapi, '3.0.3');
});

test('liveness probes are public and served by the ported app', async () => {
  await resetAll();
  const live = await call('GET', '/livez', { token: null });
  assert.equal(live.status, 200);
  assert.equal(live.json.status, 'ok');
  const ready = await call('GET', '/readyz', { token: null });
  assert.ok([200, 503].includes(ready.status));
});

test('401 contract survives the ported integration: /api -> the dashboard gate, /v1 -> the unified-key check', async () => {
  await resetAll();
  for (const path of ['/api/keys', '/api/media', '/api/backups/tables']) {
    for (const token of [null, 'fx1_not-the-real-token1']) {
      const r = await call('GET', path, { token });
      assert.equal(r.status, 401, `${path} ${token}`);
      assert.equal(r.json.error.type, 'authentication_error', `${path} type`);
      assert.match(r.json.error.message, /session|Sign in/, `${path} is the dashboard gate`);
    }
  }
  // Every wire carries its own dialect of the same rejection: OpenAI-shaped
  // under /v1, Anthropic under /v1/messages, Gemini under /v1beta.
  const wires = [
    ['GET', '/v1/models', (e) => e.type === 'authentication_error'],
    ['POST', '/v1/messages', (e) => e.type === 'authentication_error'],
    ['GET', '/v1beta/models', (e) => e.status === 'UNAUTHENTICATED' && e.code === 401],
  ];
  for (const [method, path, isAuthError] of wires) {
    for (const token of [null, 'fx1_not-the-real-token1']) {
      const r = await call(method, path, { token, body: method === 'POST' ? {} : undefined });
      assert.equal(r.status, 401, `${path} ${token}`);
      assert.ok(isAuthError(r.json.error), `${path} carries its wire's auth error`);
      assert.match(r.json.error.message, /Invalid API key/, `${path} is the app's unified-key check`);
    }
  }
  const mcp = await call('POST', '/mcp', { token: null, body: {} });
  assert.equal(mcp.status, 403, 'MCP answers through its own JSON-RPC gate');
  assert.equal(mcp.json.error.code, -32000);
});

// ------------------------------------------------- router, keys and snapshot

test('a custom endpoint registered through the original is routed by the real router', async () => {
  await resetAll();
  const env = makeEnv();
  const created = await call('POST', '/api/keys/custom', {
    env,
    body: { baseUrl: UP_BASE, apiKey: 'probe-up-key', label: 'probe', models: [{ model: 'probe/echo', displayName: 'Echo', contextWindow: 100000 }] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.platform, 'custom');

  // /v1/messages is NOT gateway-owned, so it goes to the original router.
  const before = upstreamLog.length;
  const msg = await call('POST', '/v1/messages', {
    env,
    body: { model: 'probe/echo', max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] },
  });
  assert.equal(msg.status, 200, JSON.stringify(msg.json));
  assert.equal(msg.json.role, 'assistant');
  assert.ok(upstreamLog.length > before, 'upstream was called');
  assert.equal(upstreamLog.at(-1).auth, 'Bearer probe-up-key');
});

test('a key added through the dashboard API is stored in the ported DB', async () => {
  await resetAll();
  const env = makeEnv();

  const created = await call('POST', '/api/keys', { env, body: { platform: 'groq', key: 'gsk_edge_secret_1234', label: 'dashboard-key' } });
  assert.equal(created.status, 201);

  // After the dispatch flip /api/keys is the original's own route, so the row
  // is in its SQLite table 鈥?the same table the model router reads.
  const rt = await legacy.ensureRuntime(env);
  const row = rt.db.prepare("SELECT platform, label, enabled FROM api_keys WHERE platform = 'groq'").get();
  assert.ok(row, 'key exists in SQLite');
  assert.equal(row.label, 'dashboard-key');
  assert.equal(Number(row.enabled), 1);

  const list = await call('GET', '/api/keys', { env });
  const id = list.json.find((k) => k.label === 'dashboard-key').id;
  await call('DELETE', `/api/keys/${id}`, { env });
  assert.equal(rt.db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE platform = 'groq'").get().n, 0);
});

test('the database image persists to the store and survives an isolate restart', async () => {
  await resetAll();
  const env = makeEnv();
  await call('POST', '/api/keys/custom', {
    env,
    body: { baseUrl: UP_BASE, apiKey: 'k', models: ['probe/echo'] },
  });

  // The image is flushed off the response path (ctx.waitUntil), which `call`
  // drains; so by the time the request resolves the snapshot is written.
  const stats = legacy._snapshotStats();
  assert.ok(stats.rev >= 1, `snapshot written (rev ${stats.rev})`);

  // Cold start of a new isolate: runtime forgotten, store kept.
  await legacy._resetRuntime();
  const rt = await legacy.ensureRuntime(env);
  assert.equal(rt.fresh, false, 'restored from snapshot, not re-migrated');
  assert.ok(rt.restoredBytes > 1000);
  assert.equal(rt.db.prepare("SELECT COUNT(*) AS n FROM models WHERE model_id = 'probe/echo'").get().n, 1);
});

// ---------------------------------------------------------- schema upgrades

test('an image written by an older release receives the newer migrations at boot', async () => {
  await resetAll();
  const env = makeEnv();
  await call('GET', '/api/keys', { env }); // boots and persists an image
  await legacy._resetRuntime();

  const { getConfig, setConfig } = await import('../../cloud-functions/lib/store.js');
  const snap = await getConfig('db/snapshot:v1', env);
  assert.ok(snap && snap.b64, 'snapshot written');
  const old = await openDb(new Uint8Array(Buffer.from(snap.b64, 'base64')));
  assert.ok(old.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='routing_tiers'").get());
  old.exec('DROP TABLE routing_tiers');
  old.exec("DELETE FROM migrations WHERE filename LIKE '%routing_tiers%'");
  await setConfig('db/snapshot:v1', { ...snap, b64: Buffer.from(old.export()).toString('base64') }, env);

  const rt = await legacy.ensureRuntime(env);
  assert.equal(rt.fresh, false, 'restored from the older image');
  assert.ok(
    rt.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='routing_tiers'").get(),
    'the missing table was created by the boot migrations',
  );
});

// -------------------------------------------------- encryption key recovery

test('a config document that lost the encryption key does not orphan the stored keys', async () => {
  await resetAll();
  const env = makeEnv();
  const created = await call('POST', '/api/keys', { env, body: { platform: 'groq', key: 'gsk_edge_secret_1234', label: 'survives' } });
  assert.equal(created.status, 201);

  const { getConfig } = await import('../../cloud-functions/lib/store.js');
  const originalKey = await getConfig('auth/encryption-key', env);
  assert.match(originalKey, /^[0-9a-f]{64}$/);

  // The hot store changed under us: the config document now holds a key that
  // never encrypted the provider rows (a fresh boot of an empty store writes
  // one), while the snapshot image still carries the rows.
  await setConfig('auth/encryption-key', 'f'.repeat(64), env);
  await legacy._resetRuntime();

  const list = await call('GET', '/api/keys', { env });
  const row = list.json.find((k) => k.label === 'survives');
  assert.ok(row, 'the key row is still listed');
  assert.notEqual(row.maskedKey, '[decrypt failed]', 'the stored secret opens with the recovered key');
  assert.match(row.maskedKey, /^gsk_\.\.\.1234$/);
  assert.equal(await getConfig('auth/encryption-key', env), originalKey, 'the config document is repaired');

  const diag = await call('GET', '/api/diagnostics/encryption', { env });
  assert.equal(diag.status, 200, JSON.stringify(diag.json));
  assert.equal(diag.json.stored_secrets, 1);
  assert.equal(diag.json.opened_secrets, 1, 'boot reports the recovered key opens every stored secret');
  assert.ok(!JSON.stringify(diag.json).includes(originalKey), 'no key material in diagnostics');
});

// ------------------------------------------------------ bodyless statuses

test('a 204 from the original reaches the client as a 204, not a hang', async () => {
  await resetAll();
  const minted = await call('POST', '/api/settings/url-tokens', { body: { label: 'probe' } });
  assert.equal(minted.status, 201, JSON.stringify(minted.json));
  const id = minted.json.id;

  // The route ends with `res.status(204).end()`: a Response may not carry a
  // body for 204, and a bridge that tries anyway throws inside its callback
  // and leaves the request pending until the platform times it out.
  const revoked = await call('DELETE', `/api/settings/url-tokens/${id}`);
  assert.equal(revoked.status, 204);
  assert.equal(revoked.text, '');

  const listed = await call('GET', '/api/settings/url-tokens');
  const tokens = listed.json.tokens || [];
  assert.ok(!tokens.some((t) => t.id === id && !t.revokedAt), 'the token is revoked');
});

// ------------------------------------------------------- reauth dialogs

test('the dashboard password doubles as the reauth password for key export', async () => {
  await resetAll();
  const env = makeEnv({ EDGEONE_LOGIN_EMAIL: 'boss@example.com', EDGEONE_LOGIN_PASSWORD: 'S3cret#Passw0rd' });

  const exported = await call('GET', '/api/keys/export', {
    env, headers: { 'x-reauth-password': 'S3cret#Passw0rd' },
  });
  // Nothing to export on a fresh database: what matters is that the password
  // got past the reauth gate (403 would mean it did not).
  assert.notEqual(exported.status, 403, JSON.stringify(exported.json).slice(0, 160));

  const denied = await call('GET', '/api/keys/export', {
    env, headers: { 'x-reauth-password': 'wrong-password' },
  });
  assert.equal(denied.status, 403, 'a wrong password is refused');
});

// ---------------------------------------------------------- env mirroring

test('every variable the original reads is mirrored from the platform env', async () => {
  await resetAll();
  // The platform delivers configuration on context.env; the original reads
  // process.env. Anything not mirrored is silently ignored, so pick a few from
  // different subsystems and assert they land.
  const env = makeEnv({
    FALLBACK_TIME_BUDGET_MS: '4321',
    HEALTH_CHECK_INTERVAL_MS: '60000',
    RESPONSE_CACHE_TTL_SECONDS: '120',
    FREEAPI_DB_BACKUP_URL: 'https://backup.example.com/db',
    IMAGE_NORMALIZE_QUALITY: '77',
  });
  await legacy.ensureRuntime(env);
  assert.equal(process.env.FALLBACK_TIME_BUDGET_MS, '4321');
  assert.equal(process.env.HEALTH_CHECK_INTERVAL_MS, '60000');
  assert.equal(process.env.RESPONSE_CACHE_TTL_SECONDS, '120');
  assert.equal(process.env.FREEAPI_DB_BACKUP_URL, 'https://backup.example.com/db');
  assert.equal(process.env.IMAGE_NORMALIZE_QUALITY, '77');

  // The ones this module pins must NOT be taken from the environment.
  assert.notEqual(process.env.FREEAPI_DB_PATH, ':memory:');
  assert.equal(process.env.CLIENT_DIST, '');
});
