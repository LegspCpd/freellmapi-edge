/**
 * Tests for the dashboard surface after the port: `/api/*` is served by the
 * PORTED ORIGINAL backend (lib/legacy-app.js + lib/original-app.mjs, the
 * bundle of server/src), while the EdgeOne access token still gates it and
 * `/api/auth/*` + `/api/token/rotate` stay in the gateway (lib/handler.js).
 *
 * The Blob mock lives in ./harness.mjs so this file and gateway.test.mjs
 * share one implementation 鈥?Node's `mock.module` is process-global.
 *
 * Run: node --experimental-test-module-mocks --test test/dashboard.test.mjs
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { deriveToken } from '../../cloud-functions/lib/auth.js';
import { resetStores, memStores, BUILD_SECRET } from './harness.mjs';

const { handleRequest: onRequest } = await import('../../cloud-functions/lib/handler.js');
const { _resetStores, setConfig } = await import('../../cloud-functions/lib/store.js');
const { _resetRuntime } = await import('../../cloud-functions/lib/legacy-app.js');

// Each test starts from a fresh isolate: runtime forgotten, store cleared, and
// the periodic jobs marked as just-run so no test triggers a catalog-sync
// fetch over the network.
beforeEach(async () => {
  await _resetRuntime();
  resetStores(_resetStores);
  const jobs = ['health', 'cooldown-probe', 'model-probe', 'custom-model-sync', 'builtin-discovery', 'catalog-sync', 'retention'];
  const last = {};
  for (const j of jobs) last[j] = Date.now();
  await setConfig('jobs/last-run', last, {});
});

// ---------------------------------------------------------------- helpers

const SECRET = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const TOKEN = deriveToken(SECRET);
// What a build that embeds BUILD_SECRET prints in its log.
const BUILD_TOKEN = deriveToken(BUILD_SECRET);

// Credentials per surface: `/api/*` wants a session JWT minted by
// /api/auth/login, the wire surfaces want the ported app's own unified key.
// `token: undefined` (the default) resolves the right one for the path;
// `token: null` sends nothing at all; a string is sent verbatim.
const WIRE_RE = /^\/(v1|v1beta|mcp)(\/|$)/;

async function credentialFor(path, env) {
  if (WIRE_RE.test(path)) {
    const { _unifiedApiKey } = await import('../../cloud-functions/lib/legacy-app.js');
    return _unifiedApiKey(env);
  }
  if (path.startsWith('/api/')) return (await login(env)).token || null;
  return null;
}

/** Sign in the way the dashboard does, with the deployment's account. */
async function login(env, password = TOKEN) {
  const waits = [];
  const res = await onRequest({
    request: new Request('https://gw.example.com/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: env.EDGEONE_LOGIN_EMAIL || 'operator@edgeone', password: password || env.EDGEONE_LOGIN_PASSWORD || TOKEN }),
    }),
    env,
    waitUntil: (p) => waits.push(p),
    clientIp: '203.0.113.9',
  });
  const text = await res.text();
  for (const p of waits) await p;
  try { return JSON.parse(text); } catch { return {}; }
}

async function call(method, path, { token, body, headers = {}, extraEnv = {} } = {}) {
  const env = { EDGEONE_TOKEN_SECRET: SECRET, NO_PROXY: '127.0.0.1,localhost', ...extraEnv };
  const credential = token === undefined ? await credentialFor(path, env) : token;
  const h = new Headers(headers);
  if (credential) h.set('authorization', `Bearer ${credential}`);
  if (body !== undefined) h.set('content-type', 'application/json');
  const waits = [];
  const ctx = {
    request: new Request(`https://gw.example.com${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    waitUntil: (p) => waits.push(p),
    clientIp: '203.0.113.9',
  };
  const res = await onRequest(ctx);
  const text = await res.text();
  for (const p of waits) await p;
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML or SSE */ }
  return { status: res.status, headers: res.headers, text, json };
}

// The token cache lives for 30s per module instance, so a rotation needs a
// few timer ticks before the new token is resolved again.
const drain = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setTimeout(r, 5)); };

// ------------------------------------------------------------------ token gate

test('dashboard API requires the access token', async () => {
  for (const path of ['/api/keys', '/api/models', '/api/logs']) {
    const r = await call('GET', path, { token: null });
    assert.equal(r.status, 401, path);
    assert.equal(r.json.error.type, 'authentication_error', path);
  }
});

test('/api/auth/status reports an authenticated caller for a valid token', async () => {
  const r = await call('GET', '/api/auth/status');
  assert.equal(r.status, 200);
  assert.equal(r.json.needsSetup, false);
  assert.equal(r.json.email, 'operator@edgeone');
});

test('login returns a signed session, not the secret', async () => {
  const r = await call('POST', '/api/auth/login', { token: null, body: { email: 'operator@edgeone', password: TOKEN } });
  assert.equal(r.status, 200);
  assert.equal(r.json.token.split('.').length, 3, 'JWT: header.payload.signature');
  assert.notEqual(r.json.token, TOKEN);
  assert.equal(r.json.email, 'operator@edgeone');

  const keys = await call('GET', '/api/keys', { token: r.json.token });
  assert.equal(keys.status, 200, 'the session opens the dashboard');
});

test('login rejects a wrong password', async () => {
  const r = await call('POST', '/api/auth/login', { token: null, body: { email: 'operator@edgeone', password: 'nope-nope-nope' } });
  assert.equal(r.status, 401);
});

test('the deploy-time access token is a password, never a request credential', async () => {
  const r = await call('GET', '/api/keys', { token: TOKEN });
  assert.equal(r.status, 401);
  assert.equal(r.json.error.type, 'authentication_error');
  assert.match(r.json.error.message, /not a dashboard session/);
});

test('the login account comes from the environment', async () => {
  const extraEnv = { EDGEONE_LOGIN_EMAIL: 'Boss@Example.com', EDGEONE_LOGIN_PASSWORD: 'S3cret#Passw0rd' };

  const stalePassword = await call('POST', '/api/auth/login', {
    token: null, extraEnv, body: { email: 'boss@example.com', password: TOKEN },
  });
  assert.equal(stalePassword.status, 401, 'the deploy token stops working once a password is configured');

  const ok = await call('POST', '/api/auth/login', {
    token: null, extraEnv, body: { email: 'boss@example.com', password: 'S3cret#Passw0rd' },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.email, 'boss@example.com', 'the configured email comes back lowercased');

  const wrongEmail = await call('POST', '/api/auth/login', {
    token: null, extraEnv, body: { email: 'other@example.com', password: 'S3cret#Passw0rd' },
  });
  assert.equal(wrongEmail.status, 401);

  const wrongPassword = await call('POST', '/api/auth/login', {
    token: null, extraEnv, body: { email: 'boss@example.com', password: 'S3cret#Passw0rX' },
  });
  assert.equal(wrongPassword.status, 401);
});

// -------------------------------------------- the original's dashboard API

test('the 108-row catalog is served on /api/models by the original', async () => {
  const r = await call('GET', '/api/models');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json), 'array');
  assert.ok(r.json.length >= 100, `seeded catalog (${r.json.length} models)`);
  const first = r.json[0];
  assert.equal(typeof first.platform, 'string');
  assert.equal(typeof first.modelId, 'string');
  assert.equal(typeof first.displayName, 'string');
  assert.ok(r.json.some((m) => m.platform === 'google'));
});

test('keys are created, listed, patched and deleted by the ported original', async () => {
  const created = await call('POST', '/api/keys', {
    body: { platform: 'openrouter', key: 'sk-or-v1-abcdef123456', label: 'primary' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.platform, 'openrouter');
  assert.equal(created.json.maskedKey, 'sk-o...3456');
  assert.equal(created.json.enabled, true);
  const id = created.json.id;

  const list = await call('GET', '/api/keys');
  assert.equal(list.status, 200);
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].label, 'primary');
  assert.equal(list.json[0].enabled, true);

  const patched = await call('PATCH', `/api/keys/${id}`, { body: { enabled: false, label: 'renamed' } });
  assert.equal(patched.status, 200);
  const after = await call('GET', '/api/keys');
  assert.equal(after.json[0].enabled, false);
  assert.equal(after.json[0].label, 'renamed');

  const removed = await call('DELETE', `/api/keys/${id}`);
  assert.equal(removed.status, 200);
  const empty = await call('GET', '/api/keys');
  assert.equal(empty.json.length, 0);
});

test('adding a key validates the platform and the key', async () => {
  const badPlatform = await call('POST', '/api/keys', { body: { platform: 'nope', key: 'x'.repeat(20) } });
  assert.equal(badPlatform.status, 400);
  const noKey = await call('POST', '/api/keys', { body: { platform: 'openrouter', key: '' } });
  assert.equal(noKey.status, 400);
});

test('reveal accepts the access token re-entered as the dashboard password', async () => {
  const created = await call('POST', '/api/keys', { body: { platform: 'groq', key: 'gsk_secretvalue123', label: 'reveal-me' } });
  assert.equal(created.status, 201);
  const id = created.json.id;

  // No password re-entered: the original refuses (password verification required).
  const noPw = await call('POST', `/api/keys/${id}/reveal`);
  assert.equal(noPw.status, 403);
  assert.equal(noPw.json.error.type, 'authentication_error');

  const wrong = await call('POST', `/api/keys/${id}/reveal`, { headers: { 'x-reauth-password': 'definitely-wrong' } });
  assert.equal(wrong.status, 403);

  // The token, typed into the dashboard's password dialog, is the operator's
  // local password (the client sends it as `x-reauth-password`).
  const ok = await call('POST', `/api/keys/${id}/reveal`, { headers: { 'x-reauth-password': TOKEN } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.key, 'gsk_secretvalue123');

  // Stored as a salted scrypt hash 鈥?the token itself is not in password_hash.
  const { ensureRuntime } = await import('../../cloud-functions/lib/legacy-app.js');
  const rt = await ensureRuntime({ EDGEONE_TOKEN_SECRET: SECRET, NO_PROXY: '127.0.0.1,localhost' });
  const row = rt.db.prepare("SELECT password_hash, has_local_password FROM users WHERE email = 'operator@edgeone'").get();
  assert.equal(Number(row.has_local_password), 1);
  assert.match(row.password_hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(row.password_hash.includes(TOKEN), false, 'no plaintext token in password_hash');
});

test('analytics summary comes from the ported database', async () => {
  const summary = await call('GET', '/api/analytics/summary');
  assert.equal(summary.status, 200);
  assert.equal(summary.json.totalRequests, 0);
  assert.equal(typeof summary.json.successRate, 'number');
  assert.equal(typeof summary.json.requestTypeCounts, 'object');
});

test('settings sub-endpoints answer in the original shapes', async () => {
  const compression = await call('GET', '/api/settings/compression');
  assert.equal(compression.status, 200);
  assert.equal(typeof compression.json.mode, 'string');

  const version = await call('GET', '/api/settings/version');
  assert.equal(version.status, 200);
  // The port pins FREEAPI_VERSION because the bundled app cannot find
  // desktop/package.json in an uploaded function tree.
  assert.equal(version.json.version, '0.4.1-edgeone');
});

test('profiles, fallback, health and logs come from the ported original', async () => {
  const profiles = await call('GET', '/api/profiles');
  assert.equal(profiles.status, 200);
  assert.ok(Array.isArray(profiles.json));
  assert.ok(profiles.json.some((p) => p.name === 'Default'));

  const fallback = await call('GET', '/api/fallback');
  assert.equal(fallback.status, 200);
  assert.ok(Array.isArray(fallback.json));
  assert.ok(fallback.json.length > 0, 'the seeded fallback config');

  const health = await call('GET', '/api/health');
  assert.equal(health.status, 200);
  assert.ok(Array.isArray(health.json.platforms));

  const logs = await call('GET', '/api/logs');
  assert.equal(logs.status, 200);
  assert.ok(Array.isArray(logs.json.entries));
});

test('an unknown /api path is a 404 from the original, not a canned payload', async () => {
  const r = await call('GET', '/api/nope');
  assert.equal(r.status, 404);
  assert.equal(r.json, null, 'the original returns its HTML 404, not a fake JSON body');
});

// ------------------------------------------------------------ token rotation

test('rotating the session key invalidates every issued session', async () => {
  const env = { EDGEONE_TOKEN_SECRET: SECRET, NO_PROXY: '127.0.0.1,localhost' };
  const session = (await login(env)).token;
  assert.ok(session);

  const before = await call('GET', '/api/auth/status', { token: session });
  assert.equal(before.json.authenticated, true, 'the fresh session works');

  const rotated = await call('POST', '/api/token/rotate', { token: session });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.json.rotated, true);

  const after = await call('GET', '/api/auth/status', { token: session });
  assert.equal(after.json.authenticated, false, 'the old session no longer verifies');

  const again = await call('GET', '/api/keys', { token: session });
  assert.equal(again.status, 401, 'and it cannot read the dashboard');
});

test('a deep dashboard route serves the SPA even without an Accept header', async () => {
  // Browsers send `text/html`; link previews and curl send `*/*` or nothing and
  // are still asking for a page.
  for (const headers of [{ accept: 'text/html' }, { accept: '*/*' }, {}]) {
    const r = await call('GET', '/models', { token: null, headers });
    assert.equal(r.status, 200, JSON.stringify(headers));
    assert.match(r.text, /<html/i);
  }
  // An asset path stays a 404 rather than being turned into the dashboard.
  const asset = await call('GET', '/missing.js', { token: null, headers: { accept: '*/*' } });
  assert.equal(asset.status, 404);
});
