/**
 * Local test for the EdgeOne gateway after the full port. No EdgeOne
 * credentials needed.
 *
 *   - `@edgeone/pages-blob` is replaced by an in-memory Store (./harness.mjs).
 *   - A local HTTP server plays an upstream OpenAI endpoint (JSON + SSE).
 *   - The real `onRequest(context)` entry is driven with web Requests.
 *   - /v1 and /api are served by the PORTED ORIGINAL backend (lib/legacy-app.js
 *     + lib/original-app.mjs, the bundle of server/src): the real router, the
 *     real catalog, the real keys. The gateway keeps only the token gate,
 *     `/`, `/healthz`, `/api/auth/*` and `/api/token/rotate`.
 *
 * Run: node --experimental-test-module-mocks --test test/gateway.test.mjs
 */

import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { deriveToken, strengthOk, resolveToken } from '../../cloud-functions/lib/auth.js';
import { resetStores, memStores, BUILD_SECRET } from './harness.mjs';

const { handleRequest: onRequest } = await import('../../cloud-functions/lib/handler.js');
const { _resetStores, setConfig } = await import('../../cloud-functions/lib/store.js');
const { _resetRuntime } = await import('../../cloud-functions/lib/legacy-app.js');

beforeEach(async () => {
  await _resetRuntime();
  resetStores(_resetStores);
  const jobs = ['health', 'cooldown-probe', 'model-probe', 'custom-model-sync', 'builtin-discovery', 'catalog-sync', 'retention'];
  const last = {};
  for (const j of jobs) last[j] = Date.now();
  await setConfig('jobs/last-run', last, {});
});

// ---------------------------------------------------------------- fake upstream

let upstream;
let upstreamBase;
const upstreamLog = [];

before(async () => {
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      upstreamLog.push({ url: req.url, auth: req.headers.authorization, model: body.model, stream: !!body.stream });
      if (req.url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'probe/echo', object: 'model' }] }));
        return;
      }
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"he"}}]}\n\n');
        setTimeout(() => {
          res.write('data: {"id":"s1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"y"},"finish_reason":"stop"}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }, 15);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'c1', object: 'chat.completion', model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `echo:${body.messages.at(-1).content}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamBase = `http://127.0.0.1:${upstream.address().port}/v1`;
});

after(() => new Promise((r) => upstream.close(r)));

// ---------------------------------------------------------------- helpers

const SECRET = 'c2f9a1b7e4d60835f1a9b3c7d5e2f406a1b8c9d0e3f7a2b5';
const TOKEN = deriveToken(SECRET);
const BUILD_TOKEN = deriveToken(BUILD_SECRET);

function makeEnv(extra = {}) {
  return { EDGEONE_TOKEN_SECRET: SECRET, NO_PROXY: '127.0.0.1,localhost', ...extra };
}

// Credentials per surface: `/api/*` takes a session JWT from the login form,
// the wire surfaces take the ported app's own unified key. `token: undefined`
// (the default) resolves the right one, `null` sends nothing, a string is sent
// verbatim.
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
    const { _unifiedApiKey, ensureRuntime } = await import('../../cloud-functions/lib/legacy-app.js');
    await ensureRuntime(env);
    return _unifiedApiKey(env);
  }
  if (path.startsWith('/api/')) return signIn(env);
  return null;
}

async function call(method, path, { token, body, headers = {}, extraEnv = {}, search = '' } = {}) {
  const env = makeEnv(extraEnv);
  const credential = token === undefined ? await credentialFor(path, env) : token;
  const h = new Headers(headers);
  if (credential) h.set('authorization', `Bearer ${credential}`);
  if (body !== undefined) h.set('content-type', 'application/json');
  const waits = [];
  const ctx = {
    request: new Request(`https://gw.example.com${path}${search}`, {
      method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    waitUntil: (p) => waits.push(p),
    clientIp: '203.0.113.9',
  };
  return onRequest(ctx).then(async (res) => {
    const text = await res.text();
    for (const p of waits) await p;
    let json = null;
    try { json = JSON.parse(text); } catch { /* SSE or HTML */ }
    return { status: res.status, headers: res.headers, text, json };
  });
}

// ---------------------------------------------------------------- token rules

test('strength gate accepts letters+digits+symbol >= 10', () => {
  assert.equal(strengthOk('abcd1234!xyz'), true);
  assert.equal(strengthOk('a1!a1!a1!a1'), true); // exactly 10
});

test('strength gate rejects weak manual tokens', () => {
  assert.equal(strengthOk('a1!short'), false, 'too short');
  assert.equal(strengthOk('abcdefghijkl'), false, 'no digit / symbol');
  assert.equal(strengthOk('1234567890!!'), false, 'no letter');
  assert.equal(strengthOk('abc123456789'), false, 'no symbol');
  assert.equal(strengthOk('abc_12345678'), false, '_ is allowed but is not a symbol');
  assert.equal(strengthOk('abc-12345678'), false, '- is allowed but is not a symbol');
  assert.equal(strengthOk('abc12345678.9'), false, '. is allowed but is not a symbol');
  assert.equal(strengthOk('abcd1234! xyz'), false, 'space is not allowed');
  assert.equal(strengthOk('abcd1234!"xyz'), false, 'quote is not allowed');
  assert.equal(strengthOk(''), false);
  assert.equal(strengthOk(null), false);
  assert.equal(strengthOk('a1!'.repeat(90)), false, 'over 256 chars');
});

test('generated tokens always pass the strength gate', () => {
  for (let i = 0; i < 500; i += 1) assert.equal(strengthOk(deriveToken(String(i))), true);
  assert.equal(strengthOk(TOKEN), true);
  assert.ok(TOKEN.length >= 10);
});

test('resolveToken: manual wins, weak manual throws, secret derives deterministically', () => {
  assert.equal(resolveToken({ EDGEONE_ACCESS_TOKEN: 'Manual#Passw0rd' }).token, 'Manual#Passw0rd');
  assert.throws(() => resolveToken({ EDGEONE_ACCESS_TOKEN: 'weakpass' }), /strength gate/);
  const a = resolveToken({ EDGEONE_TOKEN_SECRET: 's1' });
  const b = resolveToken({ EDGEONE_TOKEN_SECRET: 's1' });
  assert.equal(a.token, b.token);
  assert.equal(a.token, deriveToken('s1'));
  const r1 = resolveToken({});
  const r2 = resolveToken({});
  assert.notEqual(r1.token, r2.token, 'random path must differ per build');
  assert.equal(strengthOk(r1.token), true);
});

// ---------------------------------------------------------------- public routes

test('GET / is public and describes the service', async () => {
  const r = await call('GET', '/', { token: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.service, 'freellmapi-edge');
});

test('GET /healthz is public; deep probe round-trips Blob', async () => {
  const r = await call('GET', '/healthz', { token: null });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.kv, 'not-bound');

  const d = await call('GET', '/healthz', { token: null, search: '?deep=1' });
  assert.equal(d.json.storage.blob, 'ok');
  const leftovers = [...memStores.get('freellm-config').keys()].filter((k) => k.startsWith('_probe/'));
  assert.deepEqual(leftovers, [], 'probe object must be deleted');
});

test('OPTIONS is answered without auth', async () => {
  const r = await call('OPTIONS', '/v1/chat/completions', { token: null });
  assert.equal(r.status, 204);
});

// ---------------------------------------------------------------- auth gate

test('the wire surface answers with the application 401, not the dashboard gate', async () => {
  for (const token of [null, 'fx1_not-the-real-token1']) {
    const r = await call('GET', '/v1/models', { token });
    assert.equal(r.status, 401, String(token));
    assert.equal(r.json.error.type, 'authentication_error');
    assert.equal(r.json.error.message, 'Invalid API key');
  }
});

test('/api rejects a missing token as authentication_error', async () => {
  const r = await call('GET', '/api/keys', { token: null });
  assert.equal(r.status, 401);
  assert.equal(r.json.error.type, 'authentication_error');
});

test('the dashboard accepts a session via Bearer, X-API-Token and ?token=', async () => {
  const env = makeEnv();
  const session = await signIn(env);
  assert.ok(session, 'signed in');
  const a = await call('GET', '/api/keys', { token: null, headers: { authorization: `Bearer ${session}` } });
  const b = await call('GET', '/api/keys', { token: null, headers: { 'x-api-token': session } });
  const c = await call('GET', '/api/keys', { token: null, search: `?token=${encodeURIComponent(session)}` });
  for (const r of [a, b, c]) assert.equal(r.status, 200);

  const asSecret = await call('GET', '/api/keys', { token: null, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(asSecret.status, 401, 'the deploy secret is not a session');
});

test('the wire surface takes the unified key as Bearer or x-api-key only', async () => {
  const env = makeEnv();
  const { _unifiedApiKey, ensureRuntime } = await import('../../cloud-functions/lib/legacy-app.js');
  await ensureRuntime(env);
  const key = await _unifiedApiKey(env);
  assert.ok(key, 'the ported app has a unified key');

  const a = await call('GET', '/v1/models', { token: null, headers: { authorization: `Bearer ${key}` } });
  const b = await call('GET', '/v1/models', { token: null, headers: { 'x-api-key': key } });
  for (const r of [a, b]) assert.equal(r.status, 200);
  const bare = await call('GET', '/v1/models', { token: null, search: `?token=${encodeURIComponent(key)}` });
  assert.equal(bare.status, 401, 'a query credential is a dashboard habit, not an API one');

  const asDeployToken = await call('GET', '/v1/models', { token: null, headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(asDeployToken.status, 401, 'and the deploy secret is not an API key');
});

test('EDGEONE_ACCESS_TOKEN pins the login password, not the API surface', async () => {
  const extraEnv = { EDGEONE_ACCESS_TOKEN: 'Pinned#Env#Token42' };
  const ok = await call('POST', '/api/auth/login', {
    token: null, extraEnv, body: { email: 'operator@edgeone', password: 'Pinned#Env#Token42' },
  });
  assert.equal(ok.status, 200, 'the pinned token signs in');

  const stale = await call('POST', '/api/auth/login', {
    token: null, extraEnv, body: { email: 'operator@edgeone', password: TOKEN },
  });
  assert.equal(stale.status, 401, 'the derived token no longer does');

  const models = await call('GET', '/v1/models', { extraEnv });
  assert.equal(models.status, 200, 'the wire surface still uses the app key');
});

test('without any env the build token signs in and no fallback is written', async () => {
  const extraEnv = { EDGEONE_TOKEN_SECRET: '' };
  const r = await call('GET', '/', { token: BUILD_TOKEN, extraEnv });
  assert.equal(r.status, 200);
  assert.equal(r.json.token_source, 'build secret (embedded in this bundle)');
  assert.ok(!memStores.get('freellm-config')?.get('auth/fallback-secret'), 'no fallback secret written');

  const login = await call('POST', '/api/auth/login', {
    token: null, extraEnv, body: { email: 'operator@edgeone', password: BUILD_TOKEN },
  });
  assert.equal(login.status, 200, 'the build token is the password when nothing else is set');
  const keys = await call('GET', '/api/keys', { token: login.json.token, extraEnv });
  assert.equal(keys.status, 200);

  const denied = await call('GET', '/api/keys', { token: null, extraEnv });
  assert.equal(denied.status, 401);
});

// -------------------------------------------------------- unified ported router

test('/v1/models returns the ported catalog', async () => {
  const r = await call('GET', '/v1/models');
  assert.equal(r.status, 200);
  assert.equal(r.json.object, 'list');
  assert.ok(Array.isArray(r.json.data));
  assert.ok(r.json.data.length > 0);
  assert.ok(r.json.data.every((m) => typeof m.id === 'string' && m.object === 'model'));
});

test('the dashboard catalog and the model router are the same data', async () => {
  const custom = await call('POST', '/api/keys/custom', {
    body: { baseUrl: upstreamBase, apiKey: 'probe-up-key', label: 'probe', models: [{ model: 'probe/echo', displayName: 'Echo Probe' }] },
  });
  assert.equal(custom.status, 201, JSON.stringify(custom.json));
  assert.equal(custom.json.model, 'probe/echo');

  const models = await call('GET', '/api/models');
  assert.equal(models.status, 200);
  assert.ok(models.json.some((m) => m.modelId === 'probe/echo'), 'registered model visible on /api/models');
});

test('a custom endpoint is routed by the real router: JSON and SSE', async () => {
  const reg = await call('POST', '/api/keys/custom', {
    body: { baseUrl: upstreamBase, apiKey: 'probe-up-key', label: 'probe', models: [{ model: 'probe/echo' }] },
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.json));

  const before = upstreamLog.length;
  const chat = await call('POST', '/v1/chat/completions', { body: { model: 'probe/echo', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(chat.status, 200, JSON.stringify(chat.json));
  assert.equal(chat.json.choices[0].message.content, 'echo:hi');
  const last = upstreamLog.at(-1);
  assert.ok(upstreamLog.length > before, 'upstream was called');
  assert.equal(last.url, '/v1/chat/completions');
  assert.equal(last.auth, 'Bearer probe-up-key');

  const sse = await call('POST', '/v1/chat/completions', {
    body: { model: 'probe/echo', stream: true, messages: [{ role: 'user', content: 's' }] },
  });
  assert.equal(sse.status, 200);
  assert.match(sse.headers.get('content-type'), /text\/event-stream/);
  assert.equal((sse.text.match(/data: /g) || []).length, 5, 'two content chunks, finish chunk and [DONE]');
  assert.ok(sse.text.includes('"he"') && sse.text.includes('"y"'));
  assert.ok(sse.text.trimEnd().endsWith('[DONE]'));
  assert.equal(upstreamLog.at(-1).stream, true);
});

test('an unknown model reaches the router and is a 404 catalog error, not the gateway stub', async () => {
  const r = await call('POST', '/v1/chat/completions', { body: { model: 'nope/not-a-model', messages: [{ role: 'user', content: 'x' }] } });
  assert.equal(r.status, 404);
  assert.match(r.json.error.message, /not in the catalog/);
});

test('a provider key added through the dashboard is listed by the original', async () => {
  const created = await call('POST', '/api/keys', { body: { platform: 'openrouter', key: 'sk-or-v1-abcdef123456', label: 'or-key' } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const list = await call('GET', '/api/keys');
  assert.equal(list.status, 200);
  assert.ok(list.json.some((k) => k.id === created.json.id && k.platform === 'openrouter' && k.label === 'or-key'));
});

test('/api/logs and /api/analytics/summary are served by the original', async () => {
  const logs = await call('GET', '/api/logs');
  assert.equal(logs.status, 200);
  assert.ok(Array.isArray(logs.json.entries));

  const summary = await call('GET', '/api/analytics/summary');
  assert.equal(summary.status, 200);
  assert.equal(typeof summary.json.totalRequests, 'number');
});

// ------------------------------------------------------------ premium

test('premium is unlocked by default and still honours a real license', async () => {
  const r = await call('GET', '/api/premium');
  assert.equal(r.status, 200);
  assert.equal(r.json.license.valid, true, 'unlocked with no license at all');
  assert.equal(r.json.license.plan, 'lifetime');
  assert.equal(r.json.hasKey, false, 'no synthetic key pretends to exist');
  assert.equal(r.json.siteUrl, '', 'nothing to buy or manage');
  // The catalog state is still the ported app's own.
  assert.ok(r.json.catalog && typeof r.json.catalog === 'object');
});

test('activating a license goes to the ported app, which calls the license service', async () => {
  // A made-up key must come back as the license service's own rejection (or as
  // "service unreachable" on an offline machine) — either way it proves the
  // gateway forwards activation and the app validates it upstream, instead of
  // answering with a canned success.
  const r = await call('POST', '/api/premium/key', { body: { key: 'fla_0123456789abcdef0123456789abcdef' } });
  assert.notEqual(r.status, 200, 'an invalid key is not accepted');
  const detail = JSON.stringify(r.json);
  assert.match(detail, /not recognized|license service/i, detail.slice(0, 160));
});
