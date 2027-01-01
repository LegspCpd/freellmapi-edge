/**
 * Boots the ORIGINAL FreeLLMAPI backend inside the EdgeOne Node Function and
 * answers web Requests with it.
 *
 * This is the port proper. The first attempt (cloud-functions/lib/handler.js +
 * lib/api.js) hand-wrote a small subset of the server and answered the rest
 * with canned empty payloads. This module instead runs the real
 * `createApp()` from server/src/app.ts — all 31 routers, 88 services, 76
 * providers, 75 libs, bundled verbatim by build/bundle-original.js — against:
 *
 *   - a synchronous SQLite `Db` on sql.js (lib/sqlite.js), injected through
 *     the original's own `connectDb({ factory })` hook, so no better-sqlite3
 *     native addon is needed and Node 18+ is enough;
 *   - a loopback node:http server (lib/express-bridge.js), so Express's real
 *     req/res semantics (SSE, `res.on('close')` abort, body limits,
 *     trust-proxy) apply unchanged;
 *   - the platform store (lib/store.js) for durability: the SQLite image is
 *     one document, hydrated on cold start and flushed after a request that
 *     wrote (detected by SQLite's own update hook, not by guessing from the
 *     HTTP method).
 *
 * Why a whole-DB snapshot rather than row mapping: the original reads and
 * writes SQLite synchronously from 275 `getDb()` sites. Blob and Neon are
 * async-only, so those reads cannot be awaited where they happen. One
 * in-process database, made durable at the request boundary, is the design
 * that keeps all 293 source files intact. FreeLLMAPI is a single-operator
 * tool (the original assumes one user), so last-writer-wins on one object is
 * the right durability model; `dirty`/`rev` below make a lost update visible
 * instead of silent.
 *
 * Authentication: the EdgeOne access token IS the operator credential. At
 * boot it is provisioned into the original's own tables — a users row plus a
 * sessions row keyed by its SHA-256 (what `validateSession` looks up) and the
 * `unified_api_key` setting (what /v1 checks). So a request the gateway
 * already accepted with `requireToken` also passes the app's real
 * `requireAuth` / unified-key middleware with the same header, and every
 * original endpoint works without spoofing anything.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './sqlite.js';
import { handleViaExpress } from './express-bridge.js';
import { getConfig, setConfig, storageBackend, authoritativeBackend, readFromBackend, writeToBackend, copyBackends, coldBackend, listFromBackend, listKvKeys } from './store.js';
import { mergeImageInto } from './snapshot-merge.js';
import { loginPassword } from './auth.js';

const SNAPSHOT_KEY = 'db/snapshot';
/** Bump when the migration set changes so a stale image is re-created. */
const SCHEMA_VERSION = 1;
const OPERATOR_EMAIL = 'operator@edgeone';
const JOB_STATE_KEY = 'jobs/last-run';
/** Where the Neon cold-backup sync records its progress. */
const NEON_SYNC_KEY = 'jobs/neon-sync';
/** Tiny document beside the cold snapshot: its rev, so the job can tell in one
 *  small query whether the backup changed (restored, swapped) since the last
 *  push, instead of reading the whole image. */
const COLD_META_KEY = 'db/snapshot-meta';
/** The cold backup is pushed at most this often, and only when it changed. */
const NEON_PUSH_EVERY_MS = 60 * 60_000;
/** After a failed Neon write, wait this long before trying again. */
const NEON_RETRY_AFTER_ERROR_MS = 60 * 60_000;

let runtime = null;
let bootPromise = null;
let dirty = false;
let rev = 0;
let baseRev = 0;      // rev of the image we last persisted
let lostUpdates = 0;  // detected lost-update count (never silent)
let provisionedToken = null;
/** Boot's verdict on the provider-secret encryption key (diagnostics only). */
let encryptionInfo = null;
/** What boot read and merged, for the same diagnostics. */
let bootInfo = null;
/** The sql.js database opened by boot(), kept so a merge can spread the image
 *  before the runtime object exists. */
let bootedDb = null;
/** True when this isolate hydrated from a replica because the authoritative
 *  store was unreachable: writes then stay on the replica until the primary is
 *  proven to hold nothing newer. */
let primarySuspect = false;

function snapshotKey() { return `${SNAPSHOT_KEY}:v${SCHEMA_VERSION}`; }

/** Env the bundled server reads. Mirrored onto process.env because the
 *  original reads it directly in ~50 places (loadConfig, crypto, limiters). */
function applyEnv(env, encryptionKey) {
  // Mirror the platform's environment into process.env wholesale.
  //
  // The platform hands configuration to a function on `context.env`, while all
  // 200-odd reads in the original go through `process.env` — some directly,
  // some through helpers (readEnv, bool(), the proxy and cache readers), so a
  // hand-maintained allow-list silently ignores whatever it forgets. Only the
  // process variables the platform itself owns are left alone.
  const PLATFORM_OWNED = new Set([
    'PATH', 'HOME', 'PWD', 'OLDPWD', 'SHELL', 'TMPDIR', 'TMP', 'TEMP',
    'LD_PRELOAD', 'LD_LIBRARY_PATH', 'NODE_OPTIONS', 'NODE_PATH', '_',
  ]);
  for (const [key, value] of Object.entries(env || {})) {
    if (PLATFORM_OWNED.has(key)) continue;
    if (typeof value !== 'string' || value === '') continue;
    process.env[key] = value;
  }
  // The ported bundle has no repo checkout to walk for desktop/package.json
  // (the original resolves the release version from that file, else null), so
  // the platform-set version is provided via the documented env override.
  process.env.FREEAPI_VERSION = '0.4.1-edgeone';
  // The ported app never binds a port, never opens a file DB, and never
  // serves the SPA itself (the platform serves client/dist as statics).
  //
  // The path still matters: the original derives every file location from it
  // (the backups directory is `<dirname(dbPath)>/backups`), and '/var/user'
  // beside the function is read-only, so leaving ':memory:' there made
  // POST /api/backups fail with ENOENT mkdir. Point it at the isolate's temp
  // directory: the database stays in memory regardless (boot() passes
  // ':memory:' straight to connectDb), and the only files written are the
  // backups, which are isolate-local and therefore ephemeral.
  process.env.FREEAPI_DB_PATH = path.join(os.tmpdir(), 'freellmapi-edge', 'freellmapi.db');
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  process.env.CLIENT_DIST = '';
  process.env.ENCRYPTION_KEY = encryptionKey;
  // 'production' for one reason: initDb() runs the migration chain when
  // NODE_ENV !== 'development'. Error redaction and the 500-message policy
  // then match a real deployment, which is what this is.
  if (!process.env.NODE_ENV || process.env.NODE_ENV === '') process.env.NODE_ENV = 'production';
}

/** A 64-hex AES key, or null when the value is not one. */
function hexKey(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  return /^[0-9a-fA-F]{64}$/.test(s) ? s : null;
}

/** Short, non-reversible identifier for a key, same shape as the original's
 *  encryptionKeyFingerprint() (server/src/lib/crypto.ts). */
function keyFingerprint(keyHex) {
  return `sha256:${crypto.createHash('sha256').update(Buffer.from(keyHex, 'hex')).digest('hex').slice(0, 16)}`;
}

/** Try one stored provider secret with `keyHex`. `null` = nothing to check. */
function opensSecret(keyHex, row) {
  if (!row || !row.encrypted || !row.iv || !row.auth_tag) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), Buffer.from(row.iv, 'hex'), { authTagLength: 16 });
    decipher.setAuthTag(Buffer.from(row.auth_tag, 'hex'));
    decipher.update(row.encrypted, 'hex', 'utf8');
    decipher.final('utf8');
    return true;
  } catch {
    return false;
  }
}

/** The bytes a snapshot document holds: gzip-compressed (what the cold backup
 *  stores now) or plain base64 (older documents). Null when there is no image. */
function snapshotBytes(doc) {
  if (!doc || typeof doc.b64 !== 'string' || !doc.b64.length) return null;
  const raw = Buffer.from(doc.b64, 'base64');
  return doc.gz ? zlib.gunzipSync(raw) : raw;
}

/** The document written to an edge store (plain base64: read on every cold
 *  start, no gunzip on the hot path). */
function snapshotDoc(bytes, rev) {
  return { b64: Buffer.from(bytes).toString('base64'), rev, bytes: bytes.length, at: new Date().toISOString() };
}

/** The document written to the cold backup: the image is a database dump, so
 *  gzip shrinks it several times over and the quota pays for the bytes. */
function coldSnapshotDoc(bytes, rev) {
  const packed = zlib.gzipSync(Buffer.from(bytes));
  return { gz: 1, b64: packed.toString('base64'), rev, bytes: bytes.length, at: new Date().toISOString() };
}

/** The encryption-key values a saved image carries in its settings table. */
function imageKeyCandidates(bytes, Database) {
  const out = [];
  let image;
  try {
    image = new Database(new Uint8Array(bytes));
    const rows = image.exec("SELECT value FROM settings WHERE key IN ('edge_encryption_key', 'encryption_key')");
    for (const row of rows[0]?.values ?? []) out.push(row[0]);
  } catch { /* unreadable image: no candidates from it */ }
  finally { try { image?.close(); } catch { /* ignore */ } }
  return out;
}

/** A durable AES key for provider secrets.
 *
 *  The original writes its dev key next to the DB file; there is no file
 *  here, and an ephemeral key would make stored provider secrets
 *  undecryptable on the next cold start. So the key is kept in the config
 *  document, and the merged image is probed to pick the candidate that
 *  actually opens the stored provider keys: the hot store can switch (Neon to
 *  KV, a restored backup, a fresh binding), and a config document that does
 *  not travel with the rows would silently turn every key into
 *  "[decrypt failed]". Losing every candidate loses the secrets, exactly as
 *  losing .encryption-key does on the original. */
async function resolveEncryptionKey(env, db, copies = []) {
  const candidates = [];
  const errors = [];
  const add = (source, value) => {
    const key = hexKey(value);
    if (key && !candidates.some((c) => c.key === key)) candidates.push({ source, key });
  };
  const cold = coldBackend();
  const fromEnv = hexKey(env && env.ENCRYPTION_KEY);
  if (fromEnv) add('env.ENCRYPTION_KEY', fromEnv);
  else {
    const configValue = await getConfig('auth/encryption-key', env);
    add('config', configValue);
    for (const backend of copyBackends()) {
      if (backend === cold) continue; // the cold backup is not read on the hot path
      try { add(`${backend}:config`, await readFromBackend(backend, 'freellm-config', 'auth/encryption-key')); } catch (err) {
        errors.push({ source: `${backend}:config`, error: String(err?.message || err) });
      }
    }
    for (const copy of copies) {
      for (const value of imageKeyCandidates(copy.bytes, db.raw.constructor)) add(`${copy.backend}:image`, value);
    }
    for (const key of ['edge_encryption_key', 'encryption_key']) {
      try { add(`db:${key}`, db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value); } catch { /* no settings table yet */ }
    }
  }

  let rows = [];
  try {
    rows = db.prepare("SELECT encrypted_key AS encrypted, iv, auth_tag FROM api_keys WHERE length(encrypted_key) > 0").all();
  } catch { /* no api_keys table yet */ }
  const opensCount = (keyHex) => rows.filter((row) => opensSecret(keyHex, row) === true).length;

  // Only when none of the edge candidates opens a single stored secret (a key
  // mismatch — e.g. a database restored from Neon alone) does boot spend one
  // small query on the cold backup's config document. A boot whose key opens
  // the rows it has reads the edge stores and nothing else; a few orphaned
  // rows from a key that no longer exists do not justify touching Neon.
  let best = candidates.find((candidate) => opensCount(candidate.key) > 0) || null;
  if (!fromEnv && cold && rows.length > 0 && !best) {
    try {
      const coldKey = hexKey(await readFromBackend(cold, 'freellm-config', 'auth/encryption-key'));
      if (coldKey && !candidates.some((c) => c.key === coldKey)) {
        const candidate = { source: `${cold}:config`, key: coldKey };
        candidates.push(candidate);
        if (opensCount(coldKey) > opensCount(best ? best.key : '')) best = candidate;
      }
    } catch (err) {
      errors.push({ source: `${cold}:config`, error: String(err?.message || err) });
    }
  }

  const report = candidates.map((candidate) => ({
    source: candidate.source,
    fingerprint: keyFingerprint(candidate.key),
    opens: opensCount(candidate.key),
  }));
  let chosen = best || candidates[0] || null;
  let generated = false;
  if (!chosen) {
    chosen = { source: 'generated', key: crypto.randomBytes(32).toString('hex') };
    generated = true;
    console.warn('[legacy] no stored encryption key found; generated a new one for this deployment');
  }
  const configValue = hexKey(await getConfig('auth/encryption-key', env));
  if (configValue !== chosen.key) await setConfig('auth/encryption-key', chosen.key, env);

  const opened = rows.filter((row) => opensSecret(chosen.key, row) === true).length;
  encryptionInfo = {
    chosen: { source: chosen.source, fingerprint: keyFingerprint(chosen.key) },
    generated,
    candidates: report,
    errors,
    stored_secrets: rows.length,
    opened_secrets: opened,
  };
  if (rows.length > 0 && opened < rows.length) {
    console.error(`[legacy] the encryption key (${encryptionInfo.chosen.source}, ${encryptionInfo.chosen.fingerprint}) opens ${opened}/${rows.length} stored provider secrets; candidates tried: ${report.map((r) => `${r.source}=${r.fingerprint}:${r.opens}`).join(', ')}${errors.length ? `; read errors: ${errors.map((e) => `${e.source} (${e.error})`).join(', ')}` : ''}`);
  }
  return chosen.key;
}

/** How many stored provider secrets `keyHex` opens right now. */
function countOpened(keyHex, db) {
  try {
    const rows = db.prepare("SELECT encrypted_key AS encrypted, iv, auth_tag FROM api_keys WHERE length(encrypted_key) > 0").all();
    return rows.filter((row) => opensSecret(keyHex, row) === true).length;
  } catch { return 0; }
}

/** What boot decided about the provider-secret encryption key. No key material
 *  is returned — only sources, fingerprints and decrypt counts. */
export async function encryptionDiagnostics(env) {
  await ensureRuntime(env);
  return { ...(encryptionInfo || { state: 'unknown' }), boot: bootInfo };
}

/** Live view for diagnostics: the key rows inside the merged database and, when
 *  the cold backup is readable, the candidates its image carries. Read on
 *  demand only — boot never pulls the Neon image while an edge copy exists. */
export async function encryptionLive(env) {
  await ensureRuntime(env);
  const db = runtime ? runtime.db : bootedDb;
  const out = { db_rows: [], cold: null };
  if (!db) return out;
  for (const key of ['edge_encryption_key', 'encryption_key']) {
    try {
      const hex = hexKey(db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value);
      if (hex) out.db_rows.push({ key, fingerprint: keyFingerprint(hex), opens: countOpened(hex, db) });
    } catch { /* no settings table */ }
  }
  const cold = coldBackend();
  if (!cold) return out;
  try {
    const snap = await readFromBackend(cold, 'freellm-config', snapshotKey());
    const snapImage = snapshotBytes(snap);
    if (snapImage) {
      const candidates = [];
      for (const value of imageKeyCandidates(snapImage, db.raw.constructor)) {
        const hex = hexKey(value);
        if (hex) candidates.push({ fingerprint: keyFingerprint(hex), opens: countOpened(hex, db) });
      }
      out.cold = {
        rev: Number(snap.rev) || 0,
        at: snap.at || null,
        bytes: Math.round((snap.b64.length * 3) / 4),
        key_candidates: candidates,
      };
    } else {
      out.cold = { state: 'no-snapshot' };
    }
  } catch (err) {
    out.cold = { error: String(err?.message || err).slice(0, 200) };
  }
  return out;
}

/** Key names held per backend for the namespaces that carry operator state.
 *  Names only — no values — so an operator can see what each copy still has
 *  (and whether an older copy of the data is sitting in one of them). */
export async function storageInventory(env) {
  await ensureRuntime(env);
  const namespaces = ['freellm-config', 'freellm-keys', 'freellm-state'];
  const out = { chain: copyBackends(), backends: {}, kv_cache: await listKvKeys(env, 'cfg:') };
  for (const backend of copyBackends()) {
    const entry = {};
    for (const ns of namespaces) {
      try {
        const listed = await listFromBackend(backend, ns, { limit: 1000 });
        const keys = (listed?.blobs || listed?.keys || []).map((k) => (typeof k === 'string' ? k : k.key)).filter(Boolean);
        if (keys.length) entry[ns] = keys.slice(0, 60);
      } catch (err) {
        entry[ns] = { error: String(err?.message || err).slice(0, 200) };
      }
    }
    out.backends[backend] = entry;
  }
  out.neon_sync = await getConfig(NEON_SYNC_KEY, env);
  return out;
}

/**
 * Hash a local dashboard password in the original's own storage format:
 * `scrypt$<saltHex>$<hashHex>` (server/src/lib/password.ts: scrypt, 16-byte
 * salt, 64-byte key). Used so the dashboard's password re-entry dialog — which
 * sends the entered password as `x-reauth-password` and is checked by
 * `verifyCredentials` → `verifyPassword` — accepts the access token.
 * Only the salted hash is stored; the plaintext token never lands in the DB.
 */
function hashLocalPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/**
 * Provision the EdgeOne access token as the operator's credential inside the
 * original's own auth tables, and keep the unified /v1 key equal to it.
 *
 * Three bindings, all derived from the same token:
 *   - a `sessions` row keyed by sha256(token) — what `validateSession` reads
 *     (the dashboard `requireAuth` middleware);
 *   - the user's local password hash = scrypt(token) — what `verifyCredentials`
 *     checks, so revealing/exporting a key works when the operator types the
 *     dashboard password into the password dialog (sent as
 *     `x-reauth-password`, server/src/lib/reauth.ts).
 *
 * `settings.unified_api_key` is deliberately NOT touched: /v1 keeps the app's
 * own `freellmapi-…` key, the one the Keys page shows. The deploy-time access
 * token therefore opens nothing on the API surface either — it only signs
 * dashboard sessions and authenticates this port's internal callers.
 *
 * Idempotent, and re-run whenever the gateway's resolved token changes.
 */
function provisionOperator(rt, token, password = '') {
  const secret = password || token;
  const stamp = `${token}|${secret}`;
  if (!token || provisionedToken === stamp) return;
  const db = rt.db;
  const now = Date.now();
  const thirtyDays = 30 * 24 * 60 * 60 * 1000;
  const passwordHash = hashLocalPassword(secret);

  const user = db.prepare('SELECT id, password_hash, has_local_password FROM users WHERE email = ?').get(OPERATOR_EMAIL);
  if (!user) {
    db.prepare('INSERT INTO users (email, password_hash, has_local_password) VALUES (?, ?, 1)')
      .run(OPERATOR_EMAIL, passwordHash);
  } else if (user.password_hash !== passwordHash || Number(user.has_local_password) !== 1) {
    db.prepare('UPDATE users SET password_hash = ?, has_local_password = 1 WHERE id = ?').run(passwordHash, user.id);
  }
  const userId = user ? user.id : Number(db.prepare('SELECT id FROM users WHERE email = ?').get(OPERATOR_EMAIL).id);

  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const session = db.prepare('SELECT token_hash, expires_at_ms FROM sessions WHERE token_hash = ?').get(tokenHash);
  const expires = now + thirtyDays;
  if (!session) {
    db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at_ms, auth_source) VALUES (?, ?, ?, ?)')
      .run(tokenHash, userId, expires, 'password');
  } else if (Number(session.expires_at_ms) < now + thirtyDays / 2) {
    db.prepare('UPDATE sessions SET expires_at_ms = ? WHERE token_hash = ?').run(expires, tokenHash);
  }

  // A database image created by an older build carries the deploy token as the
  // unified key (provisionOperator used to equalise them). Replace it on sight:
  // the API surface must answer to the app's own `freellmapi-…` key only.
  const unified = db.prepare("SELECT value FROM settings WHERE key = 'unified_api_key'").get();
  if (unified && unified.value === token) {
    try {
      rt.original.regenerateUnifiedKey();
      console.warn('[legacy] replaced the deploy token in settings.unified_api_key with a fresh API key');
    } catch (err) {
      console.error(`[legacy] could not replace the unified key: ${err?.message || err}`);
    }
  }

  provisionedToken = stamp;
  dirty = true;
}

/** Import the ported original, from wherever this runtime put it.
 *
 *  The specifiers are built at run time on purpose: the platform's function
 *  builder inlines every static import into the one function bundle, and a
 *  bundle that carries the 3.5 MB original-app module fails at invocation with
 *  a bare 502 (nothing in the log, `/healthz` included). Kept out of the static
 *  graph, the bundle stays small and the app module is imported on the first
 *  request that needs it — the same lazy load a cold isolate would do anyway.
 *
 *  Order: the EdgeOne function output (the platform copies it there through
 *  `cloudFunctions.nodejs.includeFiles`, see the repo-root edgeone.json), then
 *  next to this file (plain Node and the local test harness). */
const ORIGINAL_APP_SPECS = [
  `./${'included_files/cloud-functions/lib/original-app.mjs'}`,
  `./${'original-app.mjs'}`,
];

async function importOriginalApp() {
  const failures = [];
  for (const spec of ORIGINAL_APP_SPECS) {
    try {
      return await import(spec);
    } catch (err) {
      failures.push(`${spec}: ${err?.message || err}`);
    }
  }
  throw new Error(`the ported original backend could not be loaded — ${failures.join('; ')}`);
}

/** Write the in-memory image to every backend, so KV, Blob and the Neon backup
 *  hold the same state. Used after a boot merge and by the backup job. */
export async function spreadSnapshot(env) {
  if (!runtime && !bootedDb) return false;
  const db = runtime ? runtime.db : bootedDb;
  if (!db) return false;
  const bytes = db.export();
  const cold = coldBackend();
  let wrote = 0;
  let coldWrote = false;
  for (const backend of copyBackends()) {
    try {
      const doc = backend === cold ? coldSnapshotDoc(bytes, baseRev) : snapshotDoc(bytes, baseRev);
      await writeToBackend(backend, 'freellm-config', snapshotKey(), doc);
      wrote += 1;
      if (backend === cold) coldWrote = true;
    } catch (err) {
      console.warn(`[legacy] could not spread the snapshot to ${backend}: ${err?.message || err}`);
    }
  }
  if (coldWrote) {
    try { await writeToBackend(cold, 'freellm-config', COLD_META_KEY, { rev: baseRev, at: new Date().toISOString() }); } catch { /* best effort */ }
    const state = (await getConfig(NEON_SYNC_KEY, env)) || {};
    const now = Date.now();
    await setConfig(NEON_SYNC_KEY, { ...state, rev: baseRev, lastPushMs: now, at: new Date(now).toISOString() }, env);
  }
  return wrote;
}

/**
 * Keep the Neon cold backup in step without spending its quota.
 *
 *  Neon is a COLD backup, not part of any request: the hot path is KV (Blob as
 *  the warm replica) and nothing here runs on it. This job runs when due
 *  (10 minutes) and costs one tiny query in the steady state:
 *
 *   1. read the backup's meta document (rev only). If its rev differs from the
 *      rev we last pushed, the backup was replaced outside this deployment (a
 *      restored Neon backup, a swapped branch, or a backup written by an older
 *      build) → PULL the image and merge rows that exist only there, by primary
 *      key, so nothing local is overwritten;
 *   2. PUSH our image (gzip-compressed) when it changed since the last push, at
 *      most once an hour, and immediately after a pull; a failed write backs
 *      off for an hour (quota exhausted, network).
 *
 *  Deletions stick: a backup that is byte-for-byte the one we pushed is never
 *  merged back, so a row deleted locally cannot be resurrected by the backup.
 */
export async function syncColdBackup(env) {
  const cold = coldBackend();
  if (!cold) return { skipped: 'no-cold-backend' };
  const db = runtime ? runtime.db : bootedDb;
  if (!db) return { skipped: 'no-db' };
  const state = { ...((await getConfig(NEON_SYNC_KEY, env)) || {}) };
  const now = Date.now();
  const backoff = state.lastPushError && now - Number(state.lastPushAttemptMs || 0) < NEON_RETRY_AFTER_ERROR_MS;
  let pulled = 0;
  let pushed = false;
  let external = false;

  if (!backoff) {
    state.lastMetaCheckMs = now;
    try {
      const meta = await readFromBackend(cold, 'freellm-config', COLD_META_KEY);
      delete state.lastMetaError;
      if (meta && Number.isFinite(Number(meta.rev))) external = Number(meta.rev) !== Number(state.rev);
      else external = true; // no meta (older build): compare against the image once
    } catch (err) {
      state.lastMetaError = String(err?.message || err).slice(0, 200);
    }
  }

  if (external) {
    try {
      const remote = await readFromBackend(cold, 'freellm-config', snapshotKey());
      delete state.lastPullError;
      const remoteImage = snapshotBytes(remote);
      if (remoteImage) {
        const result = mergeImageInto(db.raw, new Uint8Array(remoteImage), db.raw.constructor);
        if (result.merged && result.added > 0) pulled = result.added;
      }
    } catch (err) {
      state.lastPullError = String(err?.message || err).slice(0, 200);
    }
  }
  if (pulled > 0) {
    baseRev += 1;
    rev = baseRev;
    dirty = true;
    console.log(`[legacy] merged ${pulled} row(s) from the ${cold} backup`);
  }
  if (dirty) await flush(env);

  const due = !state.lastPushMs || now - Number(state.lastPushMs) >= NEON_PUSH_EVERY_MS;
  // A pull means the backup was not the copy we last pushed, so it is rewritten
  // with our (now merged) image and meta straight away.
  if (!backoff && (external || due) && baseRev > 0 && (external || state.rev !== baseRev)) {
    state.lastPushAttemptMs = now;
    try {
      await writeToBackend(cold, 'freellm-config', snapshotKey(), coldSnapshotDoc(db.export(), baseRev));
      await writeToBackend(cold, 'freellm-config', COLD_META_KEY, { rev: baseRev, at: new Date().toISOString() });
      state.rev = baseRev;
      state.lastPushMs = now;
      delete state.lastPushError;
      pushed = true;
    } catch (err) {
      state.lastPushError = String(err?.message || err).slice(0, 200);
    }
  }
  state.at = new Date().toISOString();
  await setConfig(NEON_SYNC_KEY, state, env);
  return {
    pulled, pushed, rev: baseRev, external,
    ...(state.lastMetaError ? { metaError: state.lastMetaError } : {}),
    ...(state.lastPullError ? { pullError: state.lastPullError } : {}),
    ...(state.lastPushError ? { pushError: state.lastPushError } : {}),
  };
}

/** Load a saved SQLite image, or create the schema from scratch. */
async function boot(env) {
  const t0 = Date.now();
  const original = await importOriginalApp();

  // Hydrate first so a fresh isolate does not re-run 64 migrations.
  //
  // A read that FAILS must not be mistaken for "no saved image": booting a
  // fresh database on top of an unreadable one would migrate from scratch and
  // then flush that empty schema back over the operator's data. Only a null
  // answer means "this deployment has never been written"; a thrown error is
  // surfaced so the request fails instead of destroying state.
  // Hydrate from every copy that answers, newest first, then MERGE the rest in:
  // a restored Neon backup and newer local rows in KV/Blob must not overwrite
  // each other — rows that exist on only one side are kept.
  const copies = [];
  const readErrors = [];
  const readSnapshot = async (backend) => {
    try {
      const snap = await readFromBackend(backend, 'freellm-config', snapshotKey());
      const bytes = snapshotBytes(snap);
      if (bytes) {
        copies.push({ backend, rev: Number(snap.rev) || 0, bytes, at: snap.at || null });
      }
    } catch (err) {
      readErrors.push({ backend, error: String(err?.message || err) });
      console.warn(`[legacy] could not read the snapshot from ${backend}: ${err?.message || err}`);
    }
  };
  // The edge copies answer boot. Neon is read only when neither edge copy has
  // an image (first boot after a wipe): a whole-image Neon read on every cold
  // start is what exhausted the free tier, and the sync job pulls a restored
  // Neon backup hourly anyway.
  for (const backend of copyBackends()) {
    if (backend === coldBackend()) continue;
    await readSnapshot(backend);
  }
  if (copies.length === 0 && coldBackend()) await readSnapshot(coldBackend());
  copies.sort((a, b) => b.rev - a.rev);
  const baseCopy = copies[0] || null;
  let image = baseCopy ? baseCopy.bytes : null;
  let savedRev = baseCopy ? baseCopy.rev : 0;

  const db = await openDb(image ? new Uint8Array(image) : undefined);
  bootedDb = db;
  rev = savedRev;
  baseRev = savedRev;
  primarySuspect = false;

  let mergedRows = 0;
  if (copies.length > 1) {
    let added = 0;
    for (const copy of copies.slice(1)) {
      try {
        const result = mergeImageInto(db.raw, new Uint8Array(copy.bytes), db.raw.constructor);
        if (result.merged) added += result.added;
      } catch (err) {
        console.warn(`[legacy] merge from ${copy.backend} failed: ${err?.message || err}`);
      }
    }
    mergedRows = added;
    if (added > 0) {
      // The merged result is the new truth everywhere; bump the rev so the
      // next boot sees it as the newest copy.
      savedRev += 1;
      rev = savedRev;
      baseRev = savedRev;
      dirty = true;
      console.log(`[legacy] merged ${added} row(s) from ${copies.length - 1} other copy(ies) into the ${baseCopy.backend} base`);
      await spreadSnapshot(env);
    }
  }

  bootInfo = {
    copies: copies.map((c) => ({ backend: c.backend, rev: c.rev, at: c.at })),
    base: baseCopy ? baseCopy.backend : null,
    merged_rows: mergedRows,
    read_errors: readErrors,
  };

  // The key is resolved against the MERGED image: whichever copy supplied the
  // provider rows may not be the copy that supplied the config document.
  const encryptionKey = await resolveEncryptionKey(env, db, copies);
  applyEnv(env, encryptionKey);

  // Every SQLite write flips `dirty`. SQLite tells us, instead of this module
  // guessing from the HTTP method (a GET can write: session pruning, cooldown
  // cleanup, cache load).
  try {
    db.raw.updateHook(() => { dirty = true; });
  } catch { /* older sql.js build: fall back to method-based dirty marking */ }

  // The original caches its handle in a module-local `db`; connectDb sets it.
  // ':memory:' skips WAL, the file pragmas and the permission hardening.
  original.connectDb(':memory:', { factory: () => db, ensureDir: false });

  const isFresh = !db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='migrations'",
  ).get();
  // initDb() is the original's own boot path: pending migrations, the
  // fresh-install marker, model pricing, the encryption key and the
  // key-mismatch probe. It runs on EVERY boot, not only a fresh image — a
  // snapshot written by an older release otherwise never receives the tables
  // newer code queries (e.g. routing_tiers), and auto/fusion then answer 500.
  original.initDb(':memory:', { factory: () => db, ensureDir: false });
  if (isFresh) dirty = false; // initDb's writes are the schema we just created

  // Carry the key inside the image as well as in the config document, so a
  // snapshot restored from Neon (or a boot whose hot store starts empty)
  // still opens the provider keys it holds.
  try {
    const row = db.prepare("SELECT value FROM settings WHERE key = 'edge_encryption_key'").get();
    if (!row || row.value !== encryptionKey) {
      db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('edge_encryption_key', ?)").run(encryptionKey);
      dirty = true;
    }
  } catch (err) {
    console.warn(`[legacy] could not record the encryption key with the image: ${err?.message || err}`);
  }

  const cfg = { ...original.loadConfig(), serveStaticAssets: false, clientDist: null, dbPath: ':memory:' };
  const app = original.createApp(cfg);

  // Boot-time state restoration from index.ts, in the same order.
  try { original.restoreProxySettings(); } catch (e) { console.warn(`[legacy] restoreProxySettings: ${e?.message}`); }
  try { original.loadCacheFromDb(); } catch (e) { console.warn(`[legacy] loadCacheFromDb: ${e?.message}`); }
  try { original.applyDeclarativeConfigFromEnv(); } catch (e) { console.warn(`[legacy] declarative config: ${e?.message}`); }
  // index.ts does this once at boot, while the database is quiet: cooldown rows
  // for models nobody asks about any more would otherwise sit in the table
  // forever and weigh down every rollup.
  try {
    const swept = original.cleanupExpiredCooldowns();
    if (swept > 0) console.log(`[legacy] cleared ${swept} expired cooldown(s) at boot`);
  } catch (e) { console.warn(`[legacy] cleanupExpiredCooldowns: ${e?.message}`); }
  try { original.cleanupExpiredCooldowns(); } catch { /* idle cleanup */ }

  return {
    app, db, cfg, original,
    bootedAt: new Date().toISOString(),
    coldStartMs: Date.now() - t0,
    fresh: isFresh,
    restoredBytes: image ? image.length : 0,
  };
}

/** Boot once per isolate; concurrent callers share the promise. */
export function ensureRuntime(env) {
  if (runtime) return Promise.resolve(runtime);
  if (!bootPromise) {
    bootPromise = boot(env)
      .then((rt) => { runtime = rt; return rt; })
      .catch((err) => { bootPromise = null; throw err; });
  }
  return bootPromise;
}

/** Persist the image. `rev` is written with it so a concurrent writer in
 *  another isolate is detected rather than silently overwritten. */
async function flush(env) {
  if (!runtime || !dirty) return false;
  const bytes = runtime.db.export();
  const next = baseRev + 1;
  try {
    // Before writing back to a primary we could not read at boot, ask it
    // directly: if it is back AND holds something newer than what we loaded,
    // our state is the stale one — refuse rather than clobber.
    if (primarySuspect) {
      try {
        const authoritative = await readFromBackend(authoritativeBackend(), 'freellm-config', snapshotKey());
        if (authoritative && Number(authoritative.rev) > baseRev) {
          console.error(`[legacy] ${authoritativeBackend()} recovered with snapshot rev ${authoritative.rev} (we hold ${baseRev}); not overwriting it`);
          return false;
        }
        primarySuspect = false;
      } catch { /* still down: the write below lands on the replica */ }
    }
    const current = await getConfig(snapshotKey(), env);
    // A fresh boot (baseRev 0) that finds an existing image must NOT write over
    // it: that image is the operator's data, and ours is a blank schema built
    // during an outage. This is the difference between a lost plate and a
    // wiped one — refuse, keep the loaded state in memory, and let the store
    // recover.
    if (baseRev === 0 && current && Number(current.rev) > 0) {
      console.error(`[legacy] refusing to overwrite snapshot rev ${current.rev} with a freshly booted database; not persisting this request's state`);
      return false;
    }
    if (current && Number(current.rev) > baseRev) {
      // Another isolate persisted since we hydrated. Overwriting now would
      // drop its writes, so count it and still write (single-operator tool:
      // this isolate holds the newer state for the request being served).
      lostUpdates += 1;
      console.warn(`[legacy] snapshot rev advanced ${baseRev} -> ${current.rev}; overwriting (lost-update count ${lostUpdates})`);
    }
  } catch { /* unreadable store: write anyway */ }
  await setConfig(snapshotKey(), {
    b64: Buffer.from(bytes).toString('base64'),
    rev: next,
    bytes: bytes.length,
    at: new Date().toISOString(),
  }, env);
  baseRev = next;
  rev = next;
  dirty = false;
  return true;
}

/**
 * Drive one request through the ported original.
 *
 * @param {Request} request   already handled by the caller's routing
 * @param {object}  env       platform env
 * @param {object}  ctx       platform context (waitUntil, clientIp)
 * @param {string}  token     the access token this deployment resolves to
 * @param {object}  [opts]
 * @param {boolean} [opts.injectCredential] Present `token` to the app as the
 *   operator session (Authorization + x-dashboard-token). True for /api: the
 *   gateway already validated the access token there and the app's own
 *   requireAuth would otherwise 401 a caller that used `?token=` or
 *   `X-API-Token`. False for the wire surfaces (/v1, /v1beta, /mcp): those are
 *   API clients, so the app must see the caller's OWN credential and enforce
 *   its unified-key check instead of inheriting the operator session.
 */
export async function handleOriginal(request, env, ctx, token, { injectCredential = true } = {}) {
  const rt = await ensureRuntime(env);
  if (token) {
    try {
      provisionOperator(rt, token, loginPassword(env, token));
    } catch (err) {
      // A provisioning failure must not take the whole runtime down: the app's
      // own middleware will still reject an unknown session, so the caller gets
      // a normal 401 rather than a 500, and the reason is logged.
      console.error(`[legacy] failed to provision the operator session: ${err?.message || err}`);
    }
  }

  const response = await handleViaExpress(request, rt.app, ctx, injectCredential ? (token || '') : '');

  // The DB image is the only durable state; persist it off the response path.
  // Mark the image dirty on anything that can write. SQLite's update hook is
  // the primary signal; this covers an older sql.js build without it, and the
  // /v1 + /api surfaces that log analytics rows even on a GET.
  if (dirty || request.method !== 'GET' && request.method !== 'HEAD') {
    dirty = true;
  }
  if (dirty) {
    const p = Promise.resolve()
      .then(() => flush(env))
      .catch((err) => console.error(`[legacy] failed to persist the database image: ${err?.message || err}`));
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
  }
  return response;
}

/**
 * The original's `start*()` helpers are setInterval loops that need a
 * long-lived host. In a serverless isolate they run on demand instead: each
 * job records when it last ran, and runs when its interval has elapsed.
 * Called from ctx.waitUntil after a request.
 */
const JOBS = [
  { name: 'snapshot-sync', everyMs: 10 * 60_000, run: (rt) => syncColdBackup(rt.env || {}) },
  { name: 'health', everyMs: 5 * 60_000, run: (rt) => rt.original.checkAllKeys({}) },
  { name: 'cooldown-probe', everyMs: 60_000, run: (rt) => rt.original.runCooldownProbePass() },
  { name: 'model-probe', everyMs: 5 * 60_000, run: (rt) => rt.original.runModelProbePass() },
  { name: 'custom-model-sync', everyMs: 30 * 60_000, run: (rt) => rt.original.runCustomModelSync(rt.db) },
  { name: 'builtin-discovery', everyMs: 30 * 60_000, run: (rt) => rt.original.runBuiltinModelDiscovery() },
  { name: 'catalog-sync', everyMs: 6 * 60 * 60_000, run: (rt) => rt.original.syncCatalog(false) },
  { name: 'db-backup', everyMs: 15 * 60_000, run: (rt) => {
      // The original's pump uploads the database FILE to FREEAPI_DB_BACKUP_URL/
      // TARGET/PATH on an interval; here the database lives in memory, so the
      // image is written to the temp path first and the original's own
      // encryption + upload runs on it. Skipped entirely when no target is set
      // (backupDbNow says 'not configured' by itself, but there is no reason to
      // dump 50 KB every 15 minutes for that).
      const target = process.env.FREEAPI_DB_BACKUP_TARGET
        || process.env.FREEAPI_DB_BACKUP_URL
        || process.env.FREEAPI_DB_BACKUP_PATH
        || '';
      if (!target.trim()) return;
      const file = process.env.FREEAPI_DB_PATH;
      fs.writeFileSync(file, Buffer.from(rt.db.raw.export()));
      return rt.original.backupDbNow(rt.db, file);
    } },
  { name: 'retention', everyMs: 60 * 60_000, run: (rt) => {
      const nowMs = Date.now();
      rt.original.pruneRequestAnalytics({ db: rt.db, force: true });
      rt.original.pruneServerLogs(rt.db, nowMs);
    } },
];

export async function runDueTasks(env, ctx) {
  const rt = await ensureRuntime(env);
  const last = (await getConfig(JOB_STATE_KEY, env)) || {};
  const due = JOBS.filter((j) => Date.now() - Number(last[j.name] || 0) >= j.everyMs);
  if (!due.length) return { ran: [], skipped: JOBS.length };

  const ran = [];
  for (const job of due) {
    try {
      await job.run(rt);
      ran.push(job.name);
    } catch (err) {
      ran.push(`${job.name}:error`);
      console.error(`[legacy] job ${job.name} failed: ${err?.message || err}`);
    }
  }
  const next = { ...last };
  for (const j of due) next[j.name] = Date.now();
  await setConfig(JOB_STATE_KEY, next, env);
  if (dirty) {
    const p = flush(env).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
  }
  return { ran };
}

/**
 * Schedule the ported backend's periodic maintenance after a response.
 *
 * The original starts these as setInterval loops in index.ts, which needs a
 * long-lived host. A serverless isolate has none, so the gateway calls this
 * from ctx.waitUntil and the same jobs run when they are due. Cheap when
 * nothing is due: one store read.
 *
 * Errors are swallowed here on purpose — maintenance must never turn a
 * served response into a failure.
 */
export function scheduleDueTasks(env, ctx) {
  const p = runDueTasks(env, ctx).catch((err) => {
    console.error(`[legacy] maintenance pass failed: ${err?.message || err}`);
  });
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
  return p;
}

export function runtimeStatus() {
  if (!runtime) return { state: 'not-started' };
  return {
    state: 'ready',
    backend: storageBackend(),
    fresh_boot: runtime.fresh,
    restored_bytes: runtime.restoredBytes,
    booted_at: runtime.bootedAt,
    cold_start_ms: runtime.coldStartMs,
    snapshot_rev: baseRev,
    pending_writes: dirty,
    lost_updates: lostUpdates,
    schema_version: SCHEMA_VERSION,
  };
}

/** Test hook: forget the isolate state (the loopback server included). */
export async function _resetRuntime() {
  const { _closeServer } = await import('./express-bridge.js');
  await _closeServer();
  runtime = null;
  bootPromise = null;
  dirty = false;
  rev = 0;
  baseRev = 0;
  lostUpdates = 0;
  provisionedToken = null;
  encryptionInfo = null;
  bootInfo = null;
}

/** Test hook: force the next request to persist. */
/** The ported app's own unified API key (`freellmapi-…`) — what /v1 checks.
 *  Ops/test hook: the dashboard shows it on the Keys page. */
export async function _unifiedApiKey(env) {
  const rt = await ensureRuntime(env);
  try {
    return rt.original.getUnifiedApiKey() || '';
  } catch {
    return '';
  }
}

export function _markDirty() { dirty = true; }
export function _snapshotStats() { return { rev, baseRev, dirty, lostUpdates }; }
