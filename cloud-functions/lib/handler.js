/**
 * FreeLLMAPI Edge 鈥?full serverless rewrite for EdgeOne Makers.
 *
 * One catch-all Node Function. The original FreeLLMAPI is a long-lived
 * Express + SQLite server; none of that architecture survives here. This
 * file is the whole backend: routing, auth gate, upstream proxy, dashboard
 * API, all on Blob/Neon storage with no in-process state beyond caches.
 *
 * The official dashboard SPA (client/dist) is served by the platform as
 * static assets. This function handles everything else:
 *
 *   GET  /                        service banner (JSON)
 *   GET  /healthz                 liveness (+ ?deep=1 storage probe)
 *   GET  /v1/models               OpenAI model list (proxied upstream)
 *   POST /v1/chat/completions     OpenAI chat, JSON + SSE passthrough
 *   POST /v1/completions          OpenAI completions passthrough
 *   POST /v1/embeddings           OpenAI embeddings passthrough
 *   GET  /api/*                   dashboard API (the official SPA calls these)
 *   other GET (HTML)              SPA fallback -> fetch /index.html
 *
 * Two kinds of caller, two kinds of gate:
 *
 *   /api/*   the browser dashboard. Every route except /api/auth/* requires a
 *            signed session (JWT) from POST /api/auth/login, which checks the
 *            account configured on the deployment: EDGEONE_LOGIN_EMAIL /
 *            EDGEONE_LOGIN_PASSWORD. The deploy-time access token is a signing
 *            and API secret; presenting it as a request credential gets a 401.
 *
 *   /v1/*, /v1beta, /mcp   API clients. No EdgeOne token: the original
 *            requireAuth/unified-key middleware authenticates the gateway's own
 *            `freellmapi-…` key (Keys page), like any OpenAI-compatible
 *            gateway.
 */

import crypto from 'node:crypto';
import { randomSecret, deriveToken, loginEmail, loginPassword } from './auth.js';
import { signSession, verifySession, looksLikeSession } from './session.js';
import { BUILD_SECRET } from './build-secret.js';
import {
  getConfig, setConfig, recordRequest, listRequests,
  incrementCounter, getCounter, probeStorage, kvStatus, kvDiagnostics, configureStorage,
} from './store.js';
import * as api from './api.js';
import { handleOriginal, runtimeStatus, scheduleDueTasks, encryptionDiagnostics, encryptionLive, storageInventory } from './legacy-app.js';

const SESSION_SECRET_KEY = 'auth/session-secret';
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const ROTATED_SECRET_KEY = 'auth/token-secret';
const FALLBACK_SECRET_KEY = 'auth/fallback-secret';
const SECRET_SOURCE_KEY = 'auth/secret-source';
const UPSTREAM_KEY = 'upstream/config';

const DEFAULT_UPSTREAM = {
  baseUrl: 'https://openrouter.ai/api/v1',
  apiKey: '',
  model: 'openrouter/auto',
  timeoutMs: 60_000,
};

// Per-instance cache of the resolved token. Keyed by the inputs that decide
// it, so a different env (or a rotation) can never serve a stale token; the
// TTL only bounds how long a rotation takes to propagate across instances.
let tokenCache = null; // { key, token, source, at }
const TOKEN_TTL_MS = 30_000;

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra },
  });
}

function error(status, message, type = 'gateway_error', extraHeaders = {}) {
  return json({ error: { message, type } }, status, extraHeaders);
}

function corsHeaders(request) {
  const origin = request.headers.get('origin');
  return {
    'access-control-allow-origin': origin || '*',
    'access-control-allow-headers': 'authorization, content-type, x-api-token',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'vary': 'Origin',
  };
}

// ------------------------------------------------------------------ auth

function extractToken(request) {
  const q = new URL(request.url).searchParams.get('token');
  if (q) return q;
  const authz = request.headers.get('authorization');
  if (authz && /^bearer\s+/i.test(authz)) return authz.replace(/^bearer\s+/i, '').trim();
  const header = request.headers.get('x-api-token');
  if (header) return header.trim();
  return null;
}

/** Blob keys for the token secrets.
 *
 *  ROTATED: written only by handleRotate, together with SOURCE = 'rotated'.
 *  A value found here without that marker (a stray write from an older
 *  layout) is IGNORED, so it can never shadow the build token that the
 *  build log prints.
 *
 *  FALLBACK: the random secret persisted by loadToken when the bundle has no
 *  build secret. Never written when one exists.
 *
 *  SOURCE: 'rotated' while the live token comes from a rotation. loadToken
 *  consults it so a rotation survives redeploys of the SAME build, while a
 *  redeploy with a NEW build secret takes over again (its token is what the
 *  new build log prints). */

/** Resolve the live access token. Order: the manual EDGEONE_ACCESS_TOKEN,
 *  the pinned EDGEONE_TOKEN_SECRET, a rotation done through the API, the
 *  build secret embedded in this bundle, last the random fallback secret. */
async function loadToken(env) {
  const manual = env && env.EDGEONE_ACCESS_TOKEN ? String(env.EDGEONE_ACCESS_TOKEN) : '';
  if (manual) return { token: manual, source: 'EDGEONE_ACCESS_TOKEN (manual)' };

  const pinned = env && env.EDGEONE_TOKEN_SECRET ? String(env.EDGEONE_TOKEN_SECRET) : '';
  const cacheKey = pinned ? `env:${pinned}` : 'blob';
  if (tokenCache && tokenCache.key === cacheKey && Date.now() - tokenCache.at < TOKEN_TTL_MS) {
    return tokenCache;
  }

  let secret = pinned;
  let source = 'derived from EDGEONE_TOKEN_SECRET';
  if (!secret) {
    const marker = await getConfig(SECRET_SOURCE_KEY, env);
    if (marker === 'rotated') {
      secret = (await getConfig(ROTATED_SECRET_KEY, env)) || '';
      if (secret) source = 'rotated secret (Blob)';
    }
  }
  if (!secret && BUILD_SECRET) {
    secret = BUILD_SECRET;
    source = 'build secret (embedded in this bundle)';
  }
  if (!secret) {
    secret = randomSecret();
    source = 'random fallback secret (Blob)';
    await setConfig(FALLBACK_SECRET_KEY, secret, env);
  }
  tokenCache = { key: cacheKey, token: deriveToken(secret), source, at: Date.now() };
  return tokenCache;
}

/** HMAC key for dashboard sessions. A rotation stored in Blob wins, so the
 *  operator can invalidate every existing session without a redeploy. */
async function sessionKey(env, token) {
  const rotated = await getConfig(SESSION_SECRET_KEY, env);
  if (rotated) return String(rotated);
  const pinned = env && (env.EDGEONE_JWT_SECRET || env.EDGEONE_TOKEN_SECRET);
  return String(pinned || token || BUILD_SECRET || '');
}

/** Verify the session a dashboard request carries; returns its claims or null. */
async function readSession(request, env) {
  const presented = extractToken(request);
  if (!presented || !looksLikeSession(presented)) return null;
  const { token } = await loadToken(env);
  return verifySession(presented, await sessionKey(env, token));
}

function sameSecret(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/** 401 type for a rejected token, by route family.
 *
 *  /api: 'authentication_error' is the contract the dashboard SPA relies on
 *  (client/src/lib/api.ts): a 401 of that type clears the stored session and
 *  returns to the login screen, while a relayed upstream 401 never does.
 *  /v1: 'auth_error', the gateway's own error type for API clients. */
const AUTH_ERROR_TYPE = { api: 'authentication_error', v1: 'auth_error' };

/** Gate one dashboard request: a signed session or nothing.
 *
 *  The deploy-time access token is deliberately NOT accepted here. It signs
 *  sessions and authenticates API clients, but as a bearer it is just another
 *  string, and leaving it accepted would mean a leaked build bundle hands out
 *  the dashboard. */
async function requireSession(request, env) {
  const claims = await readSession(request, env);
  if (claims) return null;
  const presented = extractToken(request);
  if (!presented) {
    return error(401, 'Missing session. Sign in with the account configured for this deployment.', AUTH_ERROR_TYPE.api, corsHeaders(request));
  }
  if (!looksLikeSession(presented)) {
    return error(401, 'That is not a dashboard session. Sign in with the account configured for this deployment.', AUTH_ERROR_TYPE.api, corsHeaders(request));
  }
  return error(401, 'Session expired or invalid. Sign in again.', AUTH_ERROR_TYPE.api, corsHeaders(request));
}

// -------------------------------------------------------------- upstream

async function loadUpstream(env) {
  const saved = await getConfig(UPSTREAM_KEY, env);
  const envUrl = env && env.UPSTREAM_BASE_URL ? String(env.UPSTREAM_BASE_URL) : '';
  const envKey = env && env.UPSTREAM_API_KEY ? String(env.UPSTREAM_API_KEY) : '';
  return {
    ...DEFAULT_UPSTREAM,
    ...(saved || {}),
    ...(envUrl ? { baseUrl: envUrl } : {}),
    ...(envKey ? { apiKey: envKey } : {}),
  };
}

function publicUpstream(cfg) {
  return {
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    timeoutMs: cfg.timeoutMs,
    hasApiKey: Boolean(cfg.apiKey),
    apiKeyPreview: cfg.apiKey ? `${cfg.apiKey.slice(0, 6)}鈥?{cfg.apiKey.slice(-4)}` : null,
  };
}

/** Validate a user-supplied upstream base URL: https only, no userinfo, no
 *  query/fragment 鈥?it becomes the prefix for every proxied call. */
function safeBaseUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.search || u.hash) return null;
  return u.toString().replace(/\/+$/, '');
}

function randomId(prefix) {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
}

function clientIp(request, ctx) {
  return request.headers.get('x-forwarded-for')?.split(',')[0].trim()
    || request.headers.get('x-real-ip')
    || (ctx && ctx.clientIp)
    || 'unknown';
}

// ------------------------------------------------------------- handlers

async function handleRoot(env) {
  const { source } = await loadToken(env);
  return json({
    service: 'freellmapi-edge',
    runtime: 'edgeone-makers-node-functions',
    storage: { backend: (await import('./store.js')).storageBackend(), kv: kvStatus(env) },
    token_source: source,
    endpoints: {
      public: ['GET /', 'GET /healthz'],
      token: ['GET /v1/models', 'POST /v1/chat/completions', 'POST /v1/completions',
        'POST /v1/embeddings', 'GET /api/* (dashboard)', 'POST /api/token/rotate'],
    },
    auth: 'Authorization: Bearer <access token>',
  });
}

async function handleHealth(request, env) {
  const deep = new URL(request.url).searchParams.get('deep') === '1';
  const body = { ok: true, at: new Date().toISOString(), kv: kvStatus(env) };
  if (deep) body.kvProbe = kvDiagnostics();
  if (deep) body.storage = await probeStorage(env);
  return json(body);
}

async function handleModels(request, env) {
  const cfg = await loadUpstream(env);
  if (cfg.apiKey) {
    try {
      const res = await fetch(`${cfg.baseUrl}/models`, {
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        signal: AbortSignal.timeout(cfg.timeoutMs),
      });
      if (res.ok) {
        const data = await res.json();
        return json(data, 200, corsHeaders(request));
      }
    } catch { /* fall through to local list */ }
  }
  return json({ object: 'list', data: [{ id: cfg.model, object: 'model', owned_by: cfg.apiKey ? 'gateway' : 'unconfigured' }] }, 200, corsHeaders(request));
}

/** Proxy a JSON request body to `<baseUrl><path>` and stream the response.
 *  Supports both SSE (`stream: true`) and plain JSON responses. */
async function proxy(request, env, path, ctx) {
  const cfg = await loadUpstream(env);
  if (!cfg.apiKey) {
    return error(503, 'Upstream not configured. Set UPSTREAM_BASE_URL / UPSTREAM_API_KEY env vars, or PUT /api/config.', 'upstream_unconfigured', corsHeaders(request));
  }
  const started = Date.now();
  let body;
  try {
    body = await request.json();
  } catch {
    return error(400, 'Request body must be JSON', 'invalid_request_error', corsHeaders(request));
  }
  if (path.endsWith('/chat/completions')) {
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
      return error(400, 'messages must be a non-empty array', 'invalid_request_error', corsHeaders(request));
    }
  }
  body.model = body.model || cfg.model;

  const id = randomId(path.endsWith('/embeddings') ? 'emb' : 'chatcmpl');
  const isStream = body.stream === true;
  let upstream;
  try {
    upstream = await fetch(`${cfg.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (err) {
    await persist(id, { id, path, model: body.model, status: 0, ms: Date.now() - started, error: String(err?.message || err).slice(0, 200) }, ctx);
    return error(502, `Upstream unreachable: ${String(err?.message || err).slice(0, 160)}`, 'upstream_error', corsHeaders(request));
  }

  const headers = corsHeaders(request);
  headers['cache-control'] = 'no-store';
  const ctype = upstream.headers.get('content-type');
  if (ctype) headers['content-type'] = ctype;
  headers['x-gateway-request-id'] = id;

  // Record asynchronously so the client's first byte is not delayed.
  const ms = Date.now() - started;
  const finalize = (extra) => persist(id, {
    id, path, model: body.model, stream: isStream, status: upstream.status, ms,
    ip: clientIp(request, ctx), at: new Date(started).toISOString(), ...extra,
  }, ctx);

  if (isStream && upstream.body) {
    let bytes = 0;
    let counted = false;
    const count = (extra) => { if (counted) return; counted = true; finalize(extra); };
    const counting = new TransformStream({
      transform(chunk, controller) { bytes += chunk.byteLength; controller.enqueue(chunk); },
      flush() { count({ bytes }); },
      cancel() { count({ bytes, aborted: true }); },
    });
    return new Response(upstream.body.pipeThrough(counting), { status: upstream.status, headers });
  }

  const text = await upstream.text();
  finalize({ bytes: text.length });
  return new Response(text, { status: upstream.status, headers });
}

function persist(id, doc, ctx) {
  const p = (async () => {
    try {
      await recordRequest(id, doc);
      if (doc.status >= 200 && doc.status < 300) await incrementCounter('requests_ok');
      else await incrementCounter('requests_failed');
    } catch (err) {
      console.error(`[gateway] failed to persist request ${id}: ${err?.message || err}`);
    }
  })();
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
  return p;
}

// ------------------------------------------------------------ dashboard API

/**
 * The dashboard API surface the official SPA calls. Endpoints that have no
 * serverless equivalent answer with an empty, well-formed payload rather
 * than an error, so the SPA renders instead of breaking.
 */
/** The premium payload the dashboard renders.
 *
 *  A license the app actually activated is returned untouched: it carries the
 *  real plan, expiry, catalog tier and billing-portal URL, and it is what makes
 *  the live feed work. With no (or an expired) license the deployment is still
 *  fully unlocked, so a synthetic lifetime entitlement is reported instead of
 *  an inactive one — the page shows "unlocked" and no upgrade prompt.
 *
 *  Everything else in the payload (catalog sync state) always comes from the
 *  ported app, so the page shows real information either way.
 */
async function premiumStatus(request, env, ctx, token) {
  let forward = {};
  try {
    if (typeof handleOriginal === 'function') {
      const res = await handleOriginal(request, env, ctx, token);
      forward = JSON.parse(await res.text());
    }
  } catch (err) {
    console.error(`[gateway] premium status fell back to a bare payload: ${err?.message || err}`);
  }
  const real = forward.license;
  if (forward.hasKey === true && real && real.valid === true) return forward;
  return {
    ...forward,
    hasKey: false,
    maskedKey: null,
    license: {
      valid: true,
      plan: 'lifetime',
      status: 'active',
      expiresAt: null,
      checkedAtMs: Date.now(),
    },
    // Nothing to buy or manage here; a real license (above) brings its own.
    siteUrl: '',
  };
}

async function handleDashboardApi(request, env, path, method, ctx, resolved) {
  const presented = extractToken(request);
  const body = ['POST', 'PUT', 'PATCH'].includes(method)
    ? await request.json().catch(() => ({}))
    : {};

  const ok = (payload, status = 200) => json(payload, status, corsHeaders(request));

  // ---- auth: the token gate doubles as the dashboard session -------------
  if (path === '/api/auth/status') {
    const claims = await readSession(request, env);
    return ok({
      needsSetup: false,
      authenticated: Boolean(claims),
      email: claims ? claims.sub : null,
      desktop: false,
      authSource: 'password',
      hasLocalPassword: true,
      reauthenticatedUntilMs: null,
    });
  }
  if (path === '/api/auth/login' || path === '/api/auth/setup') {
    // The official login form posts {email, password}. The account lives in the
    // deployment's environment (EDGEONE_LOGIN_EMAIL / EDGEONE_LOGIN_PASSWORD);
    // a successful sign-in returns a signed, expiring session token.
    const email = String(body.email || body.username || '').trim().toLowerCase();
    const password = String(body.password || body.accessToken || '');
    const expectedEmail = loginEmail(env);
    const expectedPassword = loginPassword(env, resolved);
    if (!expectedPassword) {
      return error(401, 'Sign in with the account configured for this deployment.', 'authentication_error', corsHeaders(request));
    }
    if (!sameSecret(email || expectedEmail, expectedEmail) || !sameSecret(password, expectedPassword)) {
      return error(401, 'Wrong email or password.', 'authentication_error', corsHeaders(request));
    }
    const session = signSession(expectedEmail, await sessionKey(env, resolved), { ttlSeconds: SESSION_TTL_SECONDS });
    return ok({ token: session, email: expectedEmail, expiresIn: SESSION_TTL_SECONDS });
  }
  if (path === '/api/auth/logout') return ok({ success: true });
  if (path === '/api/auth/me') {
    const claims = await readSession(request, env);
    if (!claims) return error(401, 'Authentication required', 'authentication_error', corsHeaders(request));
    return ok({ email: claims.sub, authSource: 'password', hasLocalPassword: true, reauthenticatedUntilMs: null });
  }
  if (path.startsWith('/api/auth/')) {
    return error(400, 'This deployment authenticates with an access token; account management is not available.', 'invalid_request', corsHeaders(request));
  }

  // ---- keys -------------------------------------------------------------
  if (path === '/api/keys' && method === 'GET') return ok(await api.listKeys());
  if (path === '/api/keys' && method === 'POST') return ok(await api.addKey(body), 201);
  if (path === '/api/keys/providers') return ok(await api.keyProviders());
  if (path === '/api/keys/keyless-available') return ok(await api.keylessAvailable());
  if (path === '/api/keys/export') return ok({ keys: [], format: 'env' });
  if (/^\/api\/keys\/\d+$/.test(path) && method === 'DELETE') return ok(await api.removeKey(Number(path.split('/')[3])));
  if (/^\/api\/keys\/\d+$/.test(path) && (method === 'PATCH' || method === 'PUT')) {
    return ok(await api.updateKey(Number(path.split('/')[3]), body));
  }
  if (/^\/api\/keys\/\d+\/reveal$/.test(path) && method === 'POST') {
    return ok(await api.revealKey(Number(path.split('/')[3]), presented, env, resolved));
  }
  if (/^\/api\/keys\/\d+\/cooldowns/.test(path) && method === 'DELETE') return ok({ success: true });

  // ---- models -----------------------------------------------------------
  if (path === '/api/models' && method === 'GET') return ok(await api.listModels());
  if (path === '/api/models' && method === 'POST') return ok(await api.addModel(body), 201);
  if (/^\/api\/models\/\d+$/.test(path) && method === 'DELETE') return ok(await api.removeModel(Number(path.split('/')[3])));
  if (/^\/api\/models\/\d+$/.test(path) && (method === 'PATCH' || method === 'PUT')) {
    return ok(await api.updateModel(Number(path.split('/')[3]), body));
  }
  if (/^\/api\/models\/\d+\/test$/.test(path) && method === 'POST') {
    return ok({ success: false, error: 'Model probing needs an upstream key; configure one via /api/config.' });
  }

  // ---- analytics --------------------------------------------------------
  if (path === '/api/analytics/summary') return ok(await api.analyticsSummary());
  if (path === '/api/analytics/requests') {
    return ok(await api.analyticsRequests({ limit: Number(new URL(request.url).searchParams.get('limit')) || 100 }));
  }
  if (path === '/api/analytics/timeline') return ok(await api.analyticsTimeline());
  if (path === '/api/analytics/by-model') return ok((await api.analyticsSummary()).by_model);
  if (path === '/api/analytics/by-platform') return ok((await api.analyticsSummary()).by_platform);
  if (path === '/api/analytics/by-key') return ok([]);
  if (path === '/api/analytics/by-client') return ok([]);
  if (path === '/api/analytics/errors') return ok([]);
  if (path === '/api/analytics/error-distribution') return ok([]);
  if (path === '/api/analytics/search') return ok([]);
  if (path.startsWith('/api/analytics/wrapped')) return ok({ available: false });

  // ---- logs -------------------------------------------------------------
  if (path === '/api/logs' && method === 'GET') {
    return ok(await api.listLogs({ limit: Number(new URL(request.url).searchParams.get('limit')) || 100 }));
  }
  if (path === '/api/logs/clear' && method === 'POST') return ok(await api.clearLogs());

  // ---- gateway stats ----------------------------------------------------
  if (path === '/api/stats' && method === 'GET') {
    const { source } = await loadToken(env);
    return ok(await api.stats(source, kvStatus(env)));
  }

  // ---- settings ---------------------------------------------------------
  if (path === '/api/settings/version') return ok(await api.settingsVersion());
  if (path === '/api/settings' || path.startsWith('/api/settings/')) {
    if (method === 'GET') return ok(await api.getSettings(env));
    if (method === 'PUT' || method === 'PATCH') return ok(await api.patchSettings(body, env));
  }
  if (path === '/api/health') return ok(await api.healthSummary());

  // ---- profiles ---------------------------------------------------------
  if (path === '/api/profiles' && method === 'GET') return ok(await api.listProfiles());
  if (path === '/api/profiles' && method === 'POST') return ok(await api.upsertProfile(body), 201);
  if (/^\/api\/profiles\/\d+$/.test(path) && method === 'DELETE') return ok(await api.removeProfile(Number(path.split('/')[3])));
  if (/^\/api\/profiles\/\d+$/.test(path) && (method === 'PATCH' || method === 'PUT')) {
    return ok(await api.upsertProfile({ ...body, name: body.name || 'profile' }));
  }

  // ---- fallback ---------------------------------------------------------
  if (path === '/api/fallback' && method === 'GET') return ok(await api.getFallback(env));
  if (path === '/api/fallback' && method === 'PUT') return ok(await api.setFallback(body, env));
  if (path === '/api/fallback/routing' && method === 'GET') return ok({ strategy: 'balanced', weights: {} });
  if (path === '/api/fallback/routing' && method === 'PUT') return ok({ success: true });
  if (path === '/api/fallback/token-usage') return ok([]);
  if (path === '/api/fallback/rate-limit-usage') return ok([]);
  if (path === '/api/fallback/quota-forecast') return ok([]);
  if (path === '/api/fallback/penalty-inspector') return ok({ entries: [] });

  // ---- gateway config / token ------------------------------------------
  if (path === '/api/config' && method === 'GET') return ok(publicUpstream(await loadUpstream(env)));
  if (path === '/api/config' && method === 'PUT') {
    const cfg = await loadUpstream(env);
    const next = { ...cfg };
    if (body.baseUrl !== undefined) {
      const safe = safeBaseUrl(String(body.baseUrl));
      if (!safe) return error(400, 'baseUrl must be an https URL without credentials, query or fragment', 'invalid_request_error', corsHeaders(request));
      next.baseUrl = safe;
    }
    if (body.apiKey !== undefined) {
      if (typeof body.apiKey !== 'string' || (body.apiKey !== '' && !/^[\x21-\x7e]{8,512}$/.test(body.apiKey))) {
        return error(400, 'apiKey must be a printable ASCII string of 8-512 chars, or "" to clear', 'invalid_request_error', corsHeaders(request));
      }
      next.apiKey = body.apiKey;
    }
    if (body.model !== undefined) {
      if (typeof body.model !== 'string' || !/^[\w.:/-]{1,200}$/.test(body.model)) {
        return error(400, 'model must be 1-200 chars of [A-Za-z0-9_.:/-]', 'invalid_request_error', corsHeaders(request));
      }
      next.model = body.model;
    }
    if (body.timeoutMs !== undefined) {
      const t = Number(body.timeoutMs);
      if (!Number.isFinite(t) || t < 1000 || t > 110_000) {
        return error(400, 'timeoutMs must be 1000-110000', 'invalid_request_error', corsHeaders(request));
      }
      next.timeoutMs = Math.round(t);
    }
    await setConfig(UPSTREAM_KEY, next, env);
    return ok(publicUpstream(next));
  }
  // ---- premium -------------------------------------------------------
  // Everything the product can do is unlocked whether or not a license exists,
  // so this deployment never shows a paywall. A real license is still welcome:
  // /api/premium/key forwards to the ported app, which validates it against the
  // upstream license service and stores it — after which the catalog sync
  // switches to the live tier and this reports that licence verbatim (plan,
  // expiry, billing portal and all). Without one, GET answers with a synthetic
  // lifetime entitlement so the dashboard reads "unlocked".
  if (path === '/api/premium' && method === 'GET') {
    return ok(await premiumStatus(request, env, ctx, resolved));
  }

  if (path === '/api/diagnostics/encryption' && method === 'GET') {
    // Sources, fingerprints and decrypt counts for the provider-secret key —
    // never the key itself. Answers why stored keys read as "[decrypt failed]".
    return ok({ ...(await encryptionDiagnostics(env)), live: await encryptionLive(env) });
  }
  if (path === '/api/diagnostics/storage' && method === 'GET') {
    return ok(await storageInventory(env));
  }

  if (path === '/api/token/rotate' && method === 'POST') {
    // Rotates the dashboard session key: every issued JWT stops verifying, so
    // signing in again requires the account password.
    await setConfig(SESSION_SECRET_KEY, randomSecret(), env);
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(incrementCounter('token_rotations'));
    return ok({ rotated: true, note: 'Every existing session is now invalid; sign in again.' });
  }

  // ---- endpoints with no serverless equivalent ---------------------------
  // These answer with an honest empty shape so the SPA renders.
  const EMPTY_LISTS = [
    '/api/conversations', '/api/media', '/api/embeddings', '/api/media/custom',
    '/api/embeddings/custom', '/api/client-profiles', '/api/backups', '/api/backups/tables',
    '/api/search/engines', '/api/decisions/models', '/api/cache/stats',
    '/api/compression/stats', '/api/media/usage', '/api/embeddings/usage',
    '/api/search/status', '/api/update/release', '/api/settings/url-tokens',
  ];
  if (EMPTY_LISTS.includes(path)) {
    if (path === '/api/search/status') return ok({ configured: false });
    if (path === '/api/settings/url-tokens') return ok([]);
    if (path === '/api/backups/tables') return ok({ tables: [] });
    if (path === '/api/cache/stats') return ok({ entries: 0, hits: 0, misses: 0 });
    if (path.endsWith('/usage')) return ok([]);
    return ok([]);
  }
  if (path.startsWith('/api/')) {
    // An endpoint the dashboard calls but this runtime cannot provide.
    // Answer with an honest empty shape so the SPA renders.
    return ok({ available: false, runtime: 'edgeone', note: 'Not available on the EdgeOne runtime.' });
  }
  return error(404, `No route for ${method} ${path}`, 'not_found', corsHeaders(request));
}

/** Where the dashboard's index.html can be read from, in order.
 *
 *  The catch-all function shadows the platform's static fallback, so deep
 *  dashboard routes (/models, /keys, …) reach it as HTML navigations. Fetching
 *  the site's own /index.html does NOT work: inside the function the request
 *  URL is the platform's internal origin, not the public host. The page is
 *  therefore shipped with the function (cloudFunctions.nodejs.includeFiles)
 *  and read from disk; the fetch stays as a last resort. */
const SPA_INDEX_PATHS = [
  // Where the platform puts it (cloudFunctions.nodejs.includeFiles).
  'included_files/cloud-functions/lib/dashboard-index.html',
  // Local runs: the test suite runs from edgeone-deploy/, a script from the
  // repo root.
  '../client/dist/index.html',
  'client/dist/index.html',
];

async function spaFallback(request) {
  try {
    const [{ readFileSync }, { join }] = await Promise.all([
      import('node:fs'),
      import('node:path'),
    ]);
    for (const rel of SPA_INDEX_PATHS) {
      try {
        const html = readFileSync(join(process.cwd(), rel), 'utf8');
        if (html) {
          return new Response(html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          });
        }
      } catch { /* try the next location */ }
    }
  } catch { /* fall through to the fetch */ }
  try {
    const url = new URL(request.url);
    const res = await fetch(`${url.origin}/index.html`, { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      return new Response(res.body, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
  } catch { /* fall through */ }
  return new Response('Dashboard not available', { status: 404, headers: { 'content-type': 'text/plain' } });
}

// ---------------------------------------------------------------- router

/**
 *  Routing after Step 2's completion: the ported original (lib/legacy-app.js)
 *  owns EVERY `/api/*` and every wire surface (`/v1`, `/v1beta`, `/mcp`, the
 *  Ollama `/api/*` emulation) 鈥?the real router, the real catalog, the real
 *  keys and analytics.
 *
 *  The gateway keeps ONLY what the original has no concept of:
 *
 *    GET  /               service banner
 *    GET  /healthz        liveness (+ ?deep=1 storage probe)
 *    *    /api/auth/*     the EdgeOne access token IS the dashboard session
 *    *    /api/token/rotate   rotating the EdgeOne access token
 *
 *  Everything else 鈥?including `/api/keys`, `/api/models`, `/api/analytics/*`,
 *  `/api/logs`, `/api/settings`, `/api/profiles`, `/api/fallback`, all of /v1 鈥? *  is dispatched to the bundled original, so the dashboard and the proxy read
 *  and write the same SQLite-backed state. The EdgeOne token is provisioned
 *  into the original's own users/sessions/unified_api_key at boot
 *  (legacy-app.js provisionOperator), so its requireAuth and unified-key
 *  middleware accept it with no header spoofing.
 */
const LEGACY_PROBES = new Set(['/livez', '/readyz']);

/** Unauthenticated liveness/readiness probes the ported original serves.
 *  Public by design in app.ts, so an orchestrator can poll them. */
export function isLegacyProbe(path, method) {
  return method === 'GET' && LEGACY_PROBES.has(path);
}

/** True when the gateway itself answers this path. Exact set 鈥?nothing else. */
export function isGatewayOwned(path, _method) {
  if (path === '/' || path === '/healthz') return true;
  if (path === '/api/token/rotate') return true;
  if (path === '/api/premium') return true;
  if (path === '/api/diagnostics/encryption') return true;
  if (path === '/api/diagnostics/storage') return true;
  if (path.startsWith('/api/auth/')) return true;
  return false;
}

/** True when the ported original should serve this request: everything under
 *  /api/ the gateway does not own itself, plus the wire surfaces. */
export function isLegacyRoute(path, method) {
  if (method === 'OPTIONS') return false;
  if (isGatewayOwned(path, method)) return false;
  if (path.startsWith('/api/') || path === '/api') return true;
  return /^\/(v1|v1beta|mcp)(\/|$)/.test(path);
}
export async function handleRequest(context) {
  const { request, env = {} } = context;
  await configureStorage(env, context);
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request) });

  try {
    if (method === 'GET' && path === '/') return handleRoot(env);
    if (method === 'GET' && path === '/healthz') return handleHealth(request, env);

    // Liveness / readiness probes stay unauthenticated so an orchestrator can
    // reach them, exactly as in the original app.ts.
    if (isLegacyProbe(path, method)) {
      return await handleOriginal(request, env, context, null);
    }

    if (path.startsWith('/api/')) {
      // /api/auth/* is reachable WITHOUT a session: /api/auth/status is how the
      // dashboard decides what to render, and /api/auth/login is the sign-in
      // itself. Everything else needs the JWT that login issued.
      const isAuth = path.startsWith('/api/auth/');
      if (!isAuth) {
        const denied = await requireSession(request, env);
        if (denied) return denied;
      }
      const { token } = await loadToken(env);
      if (isGatewayOwned(path, method)) {
        return await handleDashboardApi(request, env, path, method, context, token);
      }
      // Everything else under /api belongs to the ported original's own
      // routers (the dashboard reads and writes the same SQLite-backed state
      // the proxy router uses).
      const legacy = await handleOriginal(request, env, context, token);
      scheduleDueTasks(env, context);
      return legacy;
    }

    // Wire surfaces (/v1/*, /v1beta, /mcp): the real router with fallback
    // chains, cooldowns and scoring, and the Anthropic / Responses / Gemini /
    // MCP wires. Deliberately NOT behind the EdgeOne access token: an API
    // client authenticates with the gateway's own unified key (`sk-…`, the
    // Authorization header the original's requireAuth reads), exactly as an
    // OpenAI-compatible client would. The access token only guards the
    // browser dashboard below.
    if (isLegacyRoute(path, method)) {
      const { token } = await loadToken(env);
      // No credential injection: the app's own unified-key check runs against
      // whatever the client sent, so an API call is authenticated by its own
      // key rather than by the operator's dashboard session.
      const legacy = await handleOriginal(request, env, context, token, { injectCredential: false });
      scheduleDueTasks(env, context);
      return legacy;
    }

    // Anything left is a dashboard route (/models, /keys, /wrapped …): hand the
    // SPA's index.html to the client router. A browser sends
    // `Accept: text/html`; link previews, `curl` and some native clients send
    // `*/*` or nothing, and they are still asking for a page — a path with no
    // file extension is a route, not an asset. Paths under /api and /v1 were
    // already answered above, so this cannot swallow an API 404.
    const accept = request.headers.get('accept') || '';
    const looksLikeRoute = !/\.[A-Za-z0-9]{1,8}$/.test(path);
    if (method === 'GET' && (accept.includes('text/html') || (looksLikeRoute && accept.includes('*/*')))) {
      return spaFallback(request);
    }
    if (method === 'GET' && accept === '' && looksLikeRoute) {
      return spaFallback(request);
    }

    return error(404, `No route for ${method} ${path}`, 'not_found', corsHeaders(request));
  } catch (err) {
    const status = err && Number.isFinite(err.status) ? err.status : 500;
    console.error(`[gateway] ${method} ${path} -> ${err?.stack || err}`);
    return error(status, err?.message || 'Internal gateway error', 'internal_error', corsHeaders(request));
  }
}
