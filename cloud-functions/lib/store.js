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
 * Requests never touch Neon: the HOT edge store carries the traffic, Neon is a
 * cold backup that is synced on a schedule and merged at boot.
 *
 *   hot  : KV when the namespace is bound, otherwise Blob.
 *   warm : the other edge store (Blob when KV is hot) — the same data, one hop
 *          further away, used when the hot store throws.
 *   cold : Neon (when DATABASE_URL is set). Read only to merge at boot, and
 *          written only by the backup job, so the Neon quota is not spent on
 *          ordinary requests.
 *
 * Writes go to the hot store and are mirrored into the warm one. A read that
 * the hot store cannot answer falls through to the warm store and then to the
 * cold copy, read-only. `/healthz?deep=1` reports all of it.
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

/** 'primary' | 'replica' | 'cache-read-only' — what is serving right now. */
let mode = 'primary';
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
    mode = 'primary';
    cacheServed.clear();
  }
  if (!kvChecked) {
    kvChecked = true;
    const result = await probeKv(env, context);
    kvReady = result.kv;
    kvDetail = { source: result.source, error: result.error, probes: result.probes };
  }
}

/** The hot edge store: KV when bound, Blob otherwise. */
export function authoritativeBackend() {
  return kvReady ? 'kv' : 'blob';
}

/** The cold backup, when Neon is configured. */
export function coldBackend() {
  return activeDbUrl ? 'neon' : null;
}

/** Every backend this deployment can reach, hot first. */
export function storageChain() {
  const chain = [authoritativeBackend()];
  if (kvReady) chain.push('blob');
  if (activeDbUrl) chain.push('neon');
  return chain;
}

/** The backend serving right now: the hot store, or a fallback while it is
 *  down. */
export function storageBackend() {
  if (mode === 'primary') return authoritativeBackend();
  const fallback = storageChain()[1];
  return fallback || 'blob';
}

/** 'primary', 'replica' or 'cache-read-only'. */
export function storageMode() {
  return mode;
}

/** Keys currently answered from a fallback instead of the hot store. */
export function pinnedKeys() {
  return [...cacheServed].map((key) => ({ key, backend: 'fallback' }));
}

/** Backends tried, in order, when a read cannot be answered by the hot store. */
function cacheBackends() {
  const auth = authoritativeBackend();
  const caches = [];
  if (auth === 'kv') caches.push('blob');
  if (auth === 'blob' && kvReady) caches.push('kv');
  if (activeDbUrl) caches.push('neon');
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

/** Write the same call to a secondary backend. Failures are logged: a replica
 *  that cannot keep up must not fail the request the primary already served. */
async function mirror(ns, backend, method, args) {
  try {
    await implFor(backend, ns)[method](...args);
  } catch (err) {
    console.warn(`[store] replica ${backend} could not mirror ${ns}.${method}: ${err && err.message ? err.message : err}`);
  }
}

/** One store for one namespace: authoritative first, replica next, caches the
 *  last resort for reads. */
function store(ns) {
  const auth = () => authoritativeBackend();
  const replica = () => (authoritativeBackend() === 'kv' ? 'blob' : (kvReady ? 'kv' : null));
  const readCaches = () => cacheBackends();

  const read = async (method, args) => {
    const key = args[0];
    const note = (backend) => {
      mode = backend === auth() ? 'primary' : backend === replica() ? 'replica' : 'cache-read-only';
      if (typeof key === 'string') {
        if (backend === auth()) cacheServed.delete(`${ns}:${key}`);
        else cacheServed.add(`${ns}:${key}`);
      }
    };
    try {
      const value = await implFor(auth(), ns)[method](...args);
      note(auth());
      return value;
    } catch (err) {
      const rep = replica();
      if (rep) {
        try {
          const value = await implFor(rep, ns)[method](...args);
          note(rep);
          console.warn(`[store] ${auth()} unavailable (${err && err.message ? err.message : err}); serving ${ns}.${method} from the ${rep} replica`);
          return value;
        } catch (replicaErr) {
          console.warn(`[store] replica ${rep} also failed on ${ns}.${method}: ${replicaErr && replicaErr.message ? replicaErr.message : replicaErr}`);
        }
      }
      for (const backend of readCaches()) {
        try {
          const cached = await implFor(backend, ns)[method](...args);
          if (cached !== null && cached !== undefined) {
            note(backend);
            console.warn(`[store] serving ${ns}.${method} from the ${backend} cache, read-only`);
            return cached;
          }
        } catch { /* try the next cache */ }
      }
      mode = 'cache-read-only';
      throw err;
    }
  };

  const write = async (method, args) => {
    try {
      const value = await implFor(auth(), ns)[method](...args);
      mode = 'primary';
      const warm = replica();
      if (warm) await mirror(ns, warm, method, args);
      return value;
    } catch (err) {
      // The hot store is down: the warm edge store takes over so the
      // deployment keeps working. Neon is never written on the request path —
      // the backup job syncs it.
      const warm = replica();
      if (warm) {
        const value = await implFor(warm, ns)[method](...args);
        mode = 'replica';
        console.warn(`[store] ${auth()} rejected ${ns}.${method} (${err && err.message ? err.message : err}); wrote to the ${warm} store instead`);
        return value;
      }
      mode = 'cache-read-only';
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
  mode = 'primary'; cacheServed.clear();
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

/** Read one document from ONE backend, with no failover: used by the writer to
 *  ask the authoritative store directly whether it is back, and what it holds. */
export async function readFromBackend(backend, ns, key) {
  return implFor(backend, ns).get(key, { type: 'json', consistency: 'strong' });
}

/** Write one document to ONE backend, no failover — the cold-sync job and the
 *  boot merge use this to put the same image everywhere. */
export async function writeToBackend(backend, ns, key, value) {
  await implFor(backend, ns).setJSON(key, value);
}

/** Every backend that holds a copy of the data, hot first. */
export function copyBackends() {
  return storageChain();
}

/** List the keys one namespace holds in ONE backend, with no failover. */
export async function listFromBackend(backend, ns, opts = {}) {
  return implFor(backend, ns).list(opts);
}

/** List keys straight out of the KV binding (the `cfg:` cache lives there
 *  outside the namespaced rows). Empty when no KV binding is usable. */
export async function listKvKeys(env, prefix = '') {
  const kv = kvReady ? null : resolveKv(env);
  if (!kv || typeof kv.list !== 'function') return { keys: [], error: 'no KV binding' };
  try {
    const result = await kv.list({ prefix, limit: 1000 });
    return { keys: (result?.keys || result?.blobs || []).map((k) => (typeof k === 'string' ? k : k.key || k.name || '')), error: null };
  } catch (err) {
    return { keys: [], error: String(err?.message || err) };
  }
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
    if (mode === 'cache-read-only') {
      report.blob = 'read-only';
      report.detail = `${authoritativeBackend()} and its replica are both unreachable; serving the ${storageBackend()} cache read-only`;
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
