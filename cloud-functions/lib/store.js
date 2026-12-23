/**
 * Storage layer for the EdgeOne port of FreeLLMAPI.
 *
 * The original server persists everything in a single SQLite file
 * (server/src/db). EdgeOne Makers offers no embedded database in the Pages
 * Functions runtime, so the tables are mapped onto Blob namespaces — one
 * namespace per logical table — and every row becomes one object:
 *
 *   freellm-config      → settings key/value documents (small, read-mostly)
 *   freellm-keys        → api_keys rows
 *   freellm-models      → models rows
 *   freellm-profiles    → profiles + profile_models
 *   freellm-fallback    → fallback_config rows
 *   freellm-requests    → one object per request (analytics)
 *   freellm-state       → counters, cooldowns, quota observations
 *   freellm-sessions    → dashboard sessions
 *   freellm-users       → dashboard users
 *
 * Backends, in the order the deployment tries them — and it FAILS OVER, step by
 * step, like a chain of backups:
 *
 *   1. Neon — `DATABASE_URL` (serverless Postgres), the primary.
 *   2. KV   — the EdgeOne KV namespace bound to the project (whatever name the
 *             operator gave it; `KV` and `my_kv` are the documented ones). It
 *             is probed once with a write/read/delete round trip, so a binding
 *             that exists but cannot be used from this runtime drops out.
 *   3. Blob — the EdgeOne Blob namespaces; always available, strong reads.
 *
 * Every operation walks that chain: if the current backend throws (Neon out of
 * quota answers 402, say), it is marked down for a minute and the same call is
 * retried on the next one. A write that lands on a backup stays there until the
 * primary comes back; `/healthz?deep=1` reports which backend answered the
 * probe and which ones are down, so the state is visible rather than silent.
 */

import { getStore } from '@edgeone/pages-blob';
import { pgStore } from './pg-store.js';
import { kvStore, probeKv } from './kv-store.js';

export const NS = {
  config: 'freellm-config',
  keys: 'freellm-keys',
  models: 'freellm-models',
  profiles: 'freellm-profiles',
  fallback: 'freellm-fallback',
  requests: 'freellm-requests',
  state: 'freellm-state',
  sessions: 'freellm-sessions',
  users: 'freellm-users',
};

const stores = new Map();
let activeDbUrl = '';
let kvReady = null;
let kvChecked = false;
let kvDetail = null;

/** How long a backend that threw is skipped before it is tried again. */
const DOWN_MS = 60_000;
const downUntil = { neon: 0, kv: 0, blob: 0 };

/** Pick the backends for this request: Neon when DATABASE_URL is set, then KV
 *  when its binding works, then Blob. The router awaits this once per request
 *  (the KV probe is cached after the first call). */
export async function configureStorage(env, context) {
  const url = env && env.DATABASE_URL ? String(env.DATABASE_URL).trim() : '';
  if (url !== activeDbUrl) {
    activeDbUrl = url;
    stores.clear();
    downUntil.neon = 0;
  }
  if (!kvChecked) {
    kvChecked = true;
    const result = await probeKv(env, context);
    kvReady = result.kv;
    kvDetail = { source: result.source, error: result.error, probes: result.probes };
  }
}

/** The backends this request may use, primary first. Blob is the floor: if it
 *  fails too the operation throws. */
function candidates() {
  const now = Date.now();
  const out = [];
  if (activeDbUrl && downUntil.neon <= now) out.push('neon');
  if (kvReady && downUntil.kv <= now) out.push('kv');
  if (downUntil.blob <= now) out.push('blob');
  return out.length > 0 ? out : ['blob'];
}

/** The backend currently serving (what /healthz reports). */
export function storageBackend() {
  return candidates()[0];
}

/** Keys currently pinned to the backend they were read from. */
export function pinnedKeys() {
  return [...pinnedBackend.entries()].map(([key, backend]) => ({ key, backend }));
}

/** Every backend that is configured or bound, regardless of health. */
export function storageChain() {
  const chain = [];
  if (activeDbUrl) chain.push('neon');
  if (kvReady) chain.push('kv');
  chain.push('blob');
  return chain;
}

function implFor(backend, ns) {
  const cacheKey = `${backend}:${ns}`;
  if (!stores.has(cacheKey)) {
    const impl = backend === 'neon' ? pgStore(activeDbUrl, ns)
      : backend === 'kv' ? kvStore(kvReady, ns)
        : getStore(ns);
    stores.set(cacheKey, impl);
  }
  return stores.get(cacheKey);
}

/**
 * One store for one namespace, with failover across the chain.
 *
 * A key that was READ from a backend stays pinned to that backend for writes:
 * failover must never move the database image between stores, or an older copy
 * served by a backup during an outage would be written back over the primary's
 * newer state the moment the primary recovered.
 */
const pinnedBackend = new Map(); // `${ns}:${key}` -> backend

function pinnedKey(ns, key) { return `${ns}:${key}`; }

function store(ns) {
  const runOnce = async (backend, method, args) => implFor(backend, ns)[method](...args);

  const run = async (method, args) => {
    const key = args[0];
    const pin = typeof key === 'string' ? pinnedBackend.get(pinnedKey(ns, key)) : undefined;
    if (pin) {
      // Pinned writes/reads go to exactly one backend; a failure is reported
      // so the caller can retry later instead of splitting the data.
      const value = await runOnce(pin, method, args);
      downUntil[pin] = 0;
      return value;
    }
    let lastErr;
    for (const backend of candidates()) {
      try {
        const value = await runOnce(backend, method, args);
        // Pin only a read that actually found something: a null answer from
        // one backend must not stop another from serving the key later.
        if (method === 'get' && typeof key === 'string' && value !== null && value !== undefined) {
          pinnedBackend.set(pinnedKey(ns, key), backend);
        }
        return value;
      } catch (err) {
        downUntil[backend] = Date.now() + DOWN_MS;
        lastErr = err;
        console.error(`[store] ${backend} failed on ${ns}.${method}; failing over: ${err && err.message ? err.message : err}`);
      }
    }
    throw lastErr;
  };

  return {
    get: (...a) => run('get', a),
    set: (...a) => run('set', a),
    setJSON: (...a) => run('setJSON', a),
    delete: (...a) => run('delete', a),
    list: (...a) => run('list', a),
  };
}

/** Test hook: drop cached Store instances, the selected DATABASE_URL and the
 *  KV probe so a swapped backing implementation (or a cleared namespace) is
 *  picked up. */
export function _resetStores() {
  stores.clear(); activeDbUrl = ''; kvProbeDone = false; kvBinding = null; kvReady = null; kvChecked = false; kvDetail = null;
  downUntil.neon = 0; downUntil.kv = 0; downUntil.blob = 0; pinnedBackend.clear();
}

// ---------------------------------------------------------------- KV cache

let kvProbeDone = false;
let kvBinding = null;

/** Resolve the KV binding once. Makers exposes bound namespaces as globals
 *  named by the variable chosen at bind time; `env` is checked as well. */
function resolveKv(env) {
  if (kvProbeDone) return kvBinding;
  kvProbeDone = true;
  const candidates = [];
  try { candidates.push(my_kv); } catch { /* not bound */ }
  try { candidates.push(KV); } catch { /* not bound */ }
  if (env && typeof env === 'object') candidates.push(env.my_kv, env.KV);
  kvBinding = candidates.find((c) => c && typeof c.get === 'function' && typeof c.put === 'function') || null;
  return kvBinding;
}

/** Why the KV binding was accepted or rejected (for /healthz?deep=1). */
export function kvDiagnostics() {
  return kvDetail;
}

export function kvStatus(env) {
  if (kvChecked) return kvReady ? 'bound' : 'not-bound';
  return resolveKv(env) ? 'bound' : 'not-bound';
}

// -------------------------------------------------------------- documents

/** Read a JSON document from the config namespace (strong read). */
export async function getConfig(key, env) {
  const kv = kvReady ? null : resolveKv(env);
  if (kv) {
    try {
      const cached = await kv.get(`cfg:${key}`, { type: 'json' });
      if (cached !== null && cached !== undefined) return cached;
    } catch { /* cache miss / unavailable — fall through to Blob */ }
  }
  const value = await store(NS.config).get(key, { type: 'json', consistency: 'strong' });
  if (kv && value !== null) {
    try { await kv.put(`cfg:${key}`, JSON.stringify(value)); } catch { /* best-effort */ }
  }
  return value;
}

/** Write a JSON document to the config namespace and refresh the KV cache. */
export async function setConfig(key, value, env) {
  await store(NS.config).setJSON(key, value, { cacheControl: null });
  const kv = kvReady ? null : resolveKv(env);
  if (kv) {
    try { await kv.put(`cfg:${key}`, JSON.stringify(value)); } catch { /* best-effort */ }
  }
}

export async function deleteConfig(key, env) {
  await store(NS.config).delete(key);
  const kv = kvReady ? null : resolveKv(env);
  if (kv) {
    try { await kv.delete(`cfg:${key}`); } catch { /* best-effort */ }
  }
}

// ------------------------------------------------------------ table rows

/**
 * Generic row helpers for the table namespaces. A row id is the object key
 * (`<id>.json`), which keeps listings cheap (prefix scan) and makes a row
 * fetch a single strongly-consistent GET.
 */

/** Insert or replace a row. `id` must be safe as an object key. */
export async function putRow(ns, id, row) {
  await store(ns).setJSON(`${id}.json`, row, { cacheControl: null });
  return row;
}

/** Fetch one row by id, or null. */
export async function getRow(ns, id) {
  return store(ns).get(`${id}.json`, { type: 'json', consistency: 'strong' });
}

/** Delete one row. Missing rows are not an error. */
export async function deleteRow(ns, id) {
  await store(ns).delete(`${id}.json`);
}

/**
 * List rows, newest-first by descending key order. `prefix` narrows the
 * scan; `limit` caps the number of rows returned (Blob lists at most 1000
 * per call, so wider scans are paged).
 */
export async function listRows(ns, { prefix = '', limit = 200 } = {}) {
  const capped = Math.min(Math.max(1, limit), 1000);
  const { blobs } = await store(ns).list({ prefix, consistency: 'strong', limit: capped });
  const keys = blobs.map((b) => b.key).sort().reverse().slice(0, capped);
  const out = [];
  for (const key of keys) {
    const row = await store(ns).get(key, { type: 'json', consistency: 'strong' });
    if (row) out.push(row);
  }
  return out;
}

/** Count rows matching a prefix (cheap: one list call, no GETs). */
export async function countRows(ns, prefix = '') {
  const { blobs } = await store(ns).list({ prefix, consistency: 'strong', limit: 1000 });
  return blobs.length;
}

// --------------------------------------------------------------- requests

/** Persist one proxied request. Key layout: `req/<yyyy>/<mm>/<dd>/<ts>-<id>.json`
 *  so `list({ prefix })` can page by day. */
export async function recordRequest(id, doc) {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const ts = String(d.getTime()).padStart(13, '0');
  await store(NS.requests).setJSON(`req/${y}/${m}/${day}/${ts}-${id}.json`, doc, { cacheControl: null });
}

/** List recent request records, newest first. `limit` <= 1000. */
export async function listRequests({ limit = 50 } = {}) {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const { blobs } = await store(NS.requests).list({
    prefix: `req/${y}/${m}/${day}/`,
    consistency: 'strong',
    limit: Math.min(Math.max(1, limit), 1000),
  });
  // Keys are <ts>-<id>.json, so lexical sort == chronological.
  const newest = blobs.map((b) => b.key).sort().slice(-limit).reverse();
  const out = [];
  for (const key of newest) {
    const rec = await store(NS.requests).get(key, { type: 'json', consistency: 'strong' });
    if (rec) out.push(rec);
  }
  return out;
}

// ------------------------------------------------------------------ state

/** Non-atomic counter increment in the state namespace. Single-user, low
 *  concurrency; the strong read keeps the result accurate enough for stats.
 *  Returns the new value. */
export async function incrementCounter(name, by = 1) {
  const s = store(NS.state);
  const cur = Number(await s.get(`counter/${name}`, { type: 'text', consistency: 'strong' }) ?? 0);
  const next = cur + by;
  await s.set(`counter/${name}`, String(next), { cacheControl: null });
  return next;
}

export async function getCounter(name) {
  return Number(await store(NS.state).get(`counter/${name}`, { type: 'text', consistency: 'strong' }) ?? 0);
}

/** Storage self-check used by /healthz: verifies the Blob credential is
 *  usable from this runtime (writes + reads + deletes a probe object). */
export async function probeStorage(env) {
  const report = {
    backend: storageBackend(),
    chain: storageChain(),
    down: Object.entries(downUntil).filter(([, until]) => until > Date.now()).map(([name]) => name),
    pinned: pinnedKeys().slice(0, 10),
    blob: 'unknown',
    kv: kvStatus(env),
    kvProbe: kvDetail,
    detail: null,
  };
  try {
    const s = store(NS.config);
    const key = `_probe/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await s.set(key, 'ok', { cacheControl: null });
    const back = await s.get(key, { consistency: 'strong' });
    await s.delete(key);
    report.blob = back === 'ok' ? 'ok' : `roundtrip-mismatch(${JSON.stringify(back)})`;
  } catch (err) {
    report.blob = 'error';
    report.detail = String(err && err.message ? err.message : err).slice(0, 300);
  }
  return report;
}
