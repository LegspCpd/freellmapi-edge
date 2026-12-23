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
 * One store is AUTHORITATIVE, the others are CACHES of it:
 *
 *   DATABASE_URL set  → Neon is authoritative; Blob and KV cache the data.
 *   no DATABASE_URL   → Blob is authoritative; KV caches it.
 *
 * Writes go to the authoritative store only, and are mirrored into the caches
 * best-effort afterwards. A cache is read ONLY when the authoritative store
 * throws (Neon out of quota answering 402, say), and in that state the
 * deployment serves reads from the cache and REFUSES writes until the primary
 * answers again. That asymmetry is deliberate: letting a cache accept writes is
 * what once rolled the whole database back to an older copy.
 *
 * `/healthz?deep=1` reports the authoritative backend, the chain, and whether
 * it is currently serving its own data or a cached copy (`mode`).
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

/** True once the authoritative store threw: reads are served from the caches
 *  and writes are refused until it answers again. */
let cacheReadOnly = false;
/** Keys currently served from a cache rather than the primary (diagnostics). */
const cacheServed = new Set();

/** Pick the backends for this request: Neon when DATABASE_URL is set, then KV
 *  when its binding works, then Blob. The router awaits this once per request
 *  (the KV probe is cached after the first call). */
export async function configureStorage(env, context) {
  const url = env && env.DATABASE_URL ? String(env.DATABASE_URL).trim() : '';
  if (url !== activeDbUrl) {
    activeDbUrl = url;
    stores.clear();
    cacheReadOnly = false;
    cacheServed.clear();
  }
  if (!kvChecked) {
    kvChecked = true;
    const result = await probeKv(env, context);
    kvReady = result.kv;
    kvDetail = { source: result.source, error: result.error, probes: result.probes };
  }
}

/** The store that owns the data. */
export function authoritativeBackend() {
  return activeDbUrl ? 'neon' : 'blob';
}

/** Every backend this deployment can reach, authoritative first. */
export function storageChain() {
  const chain = [authoritativeBackend()];
  if (authoritativeBackend() !== 'blob') chain.push('blob');
  if (kvReady) chain.push('kv');
  return chain;
}

/** The backend serving right now: the primary, or a cache while it is down. */
export function storageBackend() {
  if (!cacheReadOnly) return authoritativeBackend();
  return cacheServed.size > 0 ? [...cacheServed.values()][0] : (storageChain()[1] || 'blob');
}

/** 'primary' or 'cache-read-only'. */
export function storageMode() {
  return cacheReadOnly ? 'cache-read-only' : 'primary';
}

/** Keys currently answered from a cache instead of the primary. */
export function pinnedKeys() {
  return [...cacheServed].map((key) => ({ key, backend: 'cache' }));
}

function cacheBackends() {
  const auth = authoritativeBackend();
  const caches = [];
  if (auth !== 'blob') caches.push('blob');
  if (kvReady) caches.push('kv');
  return caches;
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

/** Copy a successful write into the caches. Best effort by design: a cache is
 *  an optimisation, never the record. */
function mirror(ns, method, args) {
  for (const backend of cacheBackends()) {
    Promise.resolve()
      .then(() => implFor(backend, ns)[method](...args))
      .catch((err) => console.warn(`[store] cache ${backend} could not mirror ${ns}.${method}: ${err && err.message ? err.message : err}`));
  }
}

/** One store for one namespace: the authoritative backend for writes, its
 *  caches for reads the primary cannot answer. */
function store(ns) {
  const primary = () => implFor(authoritativeBackend(), ns);

  const read = async (method, args) => {
    const key = args[0];
    try {
      const value = await primary()[method](...args);
      cacheReadOnly = false;
      if (typeof key === 'string') cacheServed.delete(`${ns}:${key}`);
      return value;
    } catch (err) {
      cacheReadOnly = true;
      const failures = [];
      for (const backend of cacheBackends()) {
        try {
          const cached = await implFor(backend, ns)[method](...args);
          if (cached !== null && cached !== undefined) {
            if (typeof key === 'string') cacheServed.add(`${ns}:${key}`);
            console.warn(`[store] ${authoritativeBackend()} unavailable (${err && err.message ? err.message : err}); serving ${ns}.${method} from the ${backend} cache, read-only`);
            return cached;
          }
          failures.push(`${backend}=miss`);
        } catch (cacheErr) {
          failures.push(`${backend}=${cacheErr && cacheErr.message ? cacheErr.message : cacheErr}`);
        }
      }
      console.error(`[store] ${authoritativeBackend()} failed on ${ns}.${method} and no cache answered (${failures.join(', ')})`);
      throw err;
    }
  };

  const write = async (method, args) => {
    // Only the authoritative store accepts writes; a failure here switches the
    // deployment into cache-read-only mode instead of handing the write to a
    // cache, so a stale copy can never become the new truth.
    try {
      const value = await primary()[method](...args);
      cacheReadOnly = false;
      mirror(ns, method, args);
      return value;
    } catch (err) {
      cacheReadOnly = true;
      throw err;
    }
  };

  return {
    get: (...a) => read('get', a),
    list: (...a) => read('list', a),
    set: (...a) => write('set', a),
    setJSON: (...a) => write('setJSON', a),
    delete: (...a) => write('delete', a),
  };
}

/** Test hook: drop cached Store instances, the selected DATABASE_URL and the
 *  KV probe so a swapped backing implementation (or a cleared namespace) is
 *  picked up. */
export function _resetStores() {
  stores.clear(); activeDbUrl = ''; kvProbeDone = false; kvBinding = null; kvReady = null; kvChecked = false; kvDetail = null;
  cacheReadOnly = false; cacheServed.clear();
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
    authoritative: authoritativeBackend(),
    mode: storageMode(),
    chain: storageChain(),
    pinned: pinnedKeys().slice(0, 10),
    blob: 'unknown',
    kv: kvStatus(env),
    kvProbe: kvDetail,
    detail: null,
  };
  try {
    const s = store(NS.config);
    const key = `_probe/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (cacheReadOnly) {
      report.blob = 'read-only';
      report.detail = `${authoritativeBackend()} is unreachable; serving the ${storageBackend()} cache read-only`;
      return report;
    }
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
