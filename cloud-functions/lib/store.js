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
 * Backends, in the order the deployment picks one:
 *
 *   1. KV   — the EdgeOne KV namespace bound as `KV` (or `my_kv`). Preferred
 *             when the binding resolves and passes a write/read/delete probe.
 *             Note the platform documents KV for Edge Functions only, so in a
 *             Node Function it usually is not there; the probe decides, and a
 *             missing binding simply falls through.
 *   2. Neon — `DATABASE_URL` (serverless Postgres).
 *   3. Blob — the default; strong-consistency reads, 25 MB per object.
 *
 * A failure on a write path is surfaced to the caller — losing a row must be
 * visible, never silently downgraded to memory.
 */

import { getStore } from '@edgeone/pages-blob';
import { pgStore } from './pg-store.js';
import { kvStore, bindKv } from './kv-store.js';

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

/** Pick the backing store for this request: KV when its binding works, else
 *  Neon when DATABASE_URL is set, else the Blob namespaces. The router awaits
 *  this once per request (the KV probe is cached after the first call). */
export async function configureStorage(env) {
  const url = env && env.DATABASE_URL ? String(env.DATABASE_URL).trim() : '';
  if (url !== activeDbUrl) {
    activeDbUrl = url;
    stores.clear();
  }
  if (!kvChecked) {
    kvChecked = true;
    kvReady = await bindKv(env);
  }
}

/** 'kv', 'neon' or 'blob'. Reported by /healthz; no connection string is ever
 *  returned. */
export function storageBackend() {
  if (kvReady) return 'kv';
  return activeDbUrl ? 'neon' : 'blob';
}

function store(ns) {
  const cacheKey = `${storageBackend()}:${ns}`;
  if (!stores.has(cacheKey)) {
    const impl = kvReady ? kvStore(kvReady, ns) : (activeDbUrl ? pgStore(activeDbUrl, ns) : getStore(ns));
    stores.set(cacheKey, impl);
  }
  return stores.get(cacheKey);
}

/** Test hook: drop cached Store instances, the selected DATABASE_URL and the
 *  KV probe so a swapped backing implementation (or a cleared namespace) is
 *  picked up. */
export function _resetStores() { stores.clear(); activeDbUrl = ''; kvProbeDone = false; kvBinding = null; kvReady = null; kvChecked = false; }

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

export function kvStatus(env) {
  if (kvChecked) return kvReady ? 'bound' : 'not-bound';
  return resolveKv(env) ? 'bound' : 'not-bound';
}

// -------------------------------------------------------------- documents

/** Read a JSON document from the config namespace (strong read). */
export async function getConfig(key, env) {
  const kv = storageBackend() === 'kv' ? null : resolveKv(env);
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
  const kv = storageBackend() === 'kv' ? null : resolveKv(env);
  if (kv) {
    try { await kv.put(`cfg:${key}`, JSON.stringify(value)); } catch { /* best-effort */ }
  }
}

export async function deleteConfig(key, env) {
  await store(NS.config).delete(key);
  const kv = storageBackend() === 'kv' ? null : resolveKv(env);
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
  const report = { backend: storageBackend(), blob: 'unknown', kv: kvStatus(env), detail: null };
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
