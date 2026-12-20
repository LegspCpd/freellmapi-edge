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

async function call(method, path, { token = TOKEN, body, headers = {}, extraEnv = {} } = {}) {
  const h = new Headers(headers);
  if (token) h.set('authorization', `Bearer ${token}`);
  if (body !== undefined) h.set('content-type', 'application/json');
  const waits = [];
  const ctx = {
    request: new Request(`https://gw.example.com${path}`, {
      method,
      headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env: { EDGEONE_TOKEN_SECRET: SECRET, NO_PROXY: '127.0.0.1,localhost', ...extraEnv },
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

test('/api/auth/login accepts the access token and returns a session', async () => {
  const r = await call('POST', '/api/auth/login', { token: null, body: { accessToken: TOKEN } });
  assert.equal(r.status, 200);
  assert.equal(r.json.token, TOKEN);
});

test('/api/auth/login rejects a wrong token', async () => {
  const r = await call('POST', '/api/auth/login', { token: null, body: { accessToken: 'nope-nope-nope' } });
  assert.equal(r.status, 401);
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

test('token rotation is refused when the token is pinned by env', async () => {
  const pinned = 'Pinned#Env#Token42';
  const r = await call('POST', '/api/token/rotate', { token: pinned, extraEnv: { EDGEONE_ACCESS_TOKEN: pinned } });
  assert.equal(r.status, 409);
});

test('token rotation issues a new token when nothing is pinned', async () => {
  // No token env vars: the token comes from the bundle's BUILD_SECRET.
  const extraEnv = { EDGEONE_TOKEN_SECRET: '' };
  const bootstrap = await call('GET', '/api/auth/status', { token: BUILD_TOKEN, extraEnv });
  assert.equal(bootstrap.status, 200);
  assert.equal(bootstrap.json.authenticated, true, 'build token accepted before rotation');

  const r = await call('POST', '/api/token/rotate', { token: BUILD_TOKEN, extraEnv });
  assert.equal(r.status, 200);
  assert.notEqual(r.json.token, BUILD_TOKEN);

  // Rotation wrote its marker, so the rotated token now wins over the build
  // token even though the bundle still embeds the build secret.
  await drain();
  const okNew = await call('GET', '/api/auth/status', { token: r.json.token, extraEnv });
  assert.equal(okNew.status, 200);
  assert.equal(okNew.json.authenticated, true, 'rotated token accepted');
  const oldRejected = await call('GET', '/api/keys', { token: BUILD_TOKEN, extraEnv });
  assert.equal(oldRejected.status, 401, 'build token rejected after rotation');
});
