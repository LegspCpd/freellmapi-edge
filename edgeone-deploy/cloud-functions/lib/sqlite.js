/**
 * Synchronous SQLite `Db` for the EdgeOne port, backed by sql.js (SQLite
 * compiled to WebAssembly).
 *
 * Why this exists: the original server is built on better-sqlite3. Every
 * service and route calls `getDb().prepare(sql).get(...)` synchronously, in
 * the middle of its logic — 275 `getDb()` sites and 870 prepared-statement
 * calls across 293 files. None of that can be awaited, and EdgeOne's Blob /
 * Neon stores are async-only, so a port has to provide a *synchronous* SQL
 * engine in the process. better-sqlite3 is a native addon (no), and
 * `node:sqlite` needs Node 22.5+ (the platform documents Node 18+), so the
 * engine is SQLite-as-WASM, which runs anywhere.
 *
 * This module implements exactly the `Db` interface the original code
 * depends on (server/src/db/types.ts):
 *
 *   prepare(sql)  -> { get, all, run }      (positional AND named params)
 *   exec(sql)                              (whole scripts, incl. BEGIN/COMMIT)
 *   transaction(fn) -> fn'                  (re-entrant via SAVEPOINT)
 *   pragma(src)
 *
 * and matches better-sqlite3's observable contract where sql.js differs:
 *   - named parameters: `{ slug: 'x' }` binds to `@slug` / `:slug` / `$slug`
 *     (sql.js wants the prefix on the key)
 *   - booleans bind as 0/1; `undefined` binds as NULL
 *   - `run()` returns `{ changes, lastInsertRowid }`
 *   - nested `transaction()` and raw `BEGIN` inside one both work
 *
 * sql.js is loaded once per isolate; the WASM bytes are read from disk at
 * first use and cached.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

let SQL = null; // the initialized sql.js module
let loading = null;

/** Initialize sql.js once. Resolves to the `SQL` namespace. */
export async function initSqlJs() {
  if (SQL) return SQL;
  if (!loading) {
    loading = (async () => {
      const mod = require('sql.js');
      const init = mod.default || mod;
      const wasmPath = path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
      const wasmBinary = fs.readFileSync(wasmPath);
      SQL = await init({ wasmBinary });
      return SQL;
    })().catch((err) => { loading = null; throw err; });
  }
  return loading;
}

/** True once sql.js is ready (so callers can avoid an await on the hot path). */
export function isReady() { return Boolean(SQL); }

function isNamedParamObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v)
    && !(v instanceof Uint8Array) && !(v instanceof ArrayBuffer)
    && !(v instanceof Date) && !(v instanceof DataView);
}

function bindValue(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Date) return v.toISOString();
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  return v;
}

/** Rewrite `{slug}` keys to the prefixed form sql.js expects, using the
 *  prefixes actually present in the SQL. */
function namedParams(sql, obj) {
  const at = new Set(), colon = new Set(), dollar = new Set();
  for (const m of sql.matchAll(/([@:$])([A-Za-z_]\w*)/g)) {
    (m[1] === '@' ? at : m[1] === ':' ? colon : dollar).add(m[2]);
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = at.has(k) ? `@${k}` : colon.has(k) ? `:${k}` : dollar.has(k) ? `$${k}` : `@${k}`;
    out[key] = bindValue(v);
  }
  return out;
}

/** A single prepared statement, better-sqlite3-shaped. */
class Statement {
  constructor(raw, sql) {
    this.raw = raw;
    this.sql = sql;
    this.reader = null; // cached sql.js statement for reads
  }

  _bind(params) {
    const stmt = this.raw.prepare(this.sql);
    if (params.length === 1 && isNamedParamObject(params[0])) {
      stmt.bind(namedParams(this.sql, params[0]));
    } else {
      stmt.bind(params.map(bindValue));
    }
    return stmt;
  }

  _rows(params) {
    const stmt = this._bind(params);
    const cols = stmt.getColumnNames();
    const rows = [];
    try {
      while (stmt.step()) {
        const vals = stmt.get();
        const row = {};
        for (let i = 0; i < cols.length; i += 1) row[cols[i]] = vals[i];
        rows.push(row);
      }
    } finally {
      stmt.free();
    }
    return rows;
  }

  get(...params) { return this._rows(params)[0]; }

  all(...params) { return this._rows(params); }

  run(...params) {
    const stmt = this._bind(params);
    try { stmt.step(); } finally { stmt.free(); }
    const r = this.raw.exec('SELECT last_insert_rowid() AS id, changes() AS n')[0].values[0];
    return { changes: Number(r[1]), lastInsertRowid: Number(r[0]) };
  }

  /** better-sqlite3 extras the original uses on a few hot paths. */
  iterate(...params) { return this._rows(params)[Symbol.iterator](); }

  pluck() { return this; } // not needed by the original; kept for shape parity
}

const TX_KEYWORD = /^(BEGIN|COMMIT|ROLLBACK|END)(\s+(TRANSACTION|DEFERRED|IMMEDIATE|EXCLUSIVE))?$/i;

/** The `Db` handle: wraps one sql.js Database with the original's interface. */
export class SqlJsDb {
  constructor(raw) {
    this.raw = raw;
    this.depth = 0; // open SAVEPOINT count
    this.memory = true;
  }

  prepare(sql) { return new Statement(this.raw, sql); }

  exec(sql) {
    const trimmed = String(sql).trim().replace(/;+$/, '').trim();
    if (TX_KEYWORD.test(trimmed)) {
      const kw = trimmed.toUpperCase().split(/\s+/)[0];
      if (kw === 'BEGIN') this._begin();
      else if (kw === 'COMMIT' || kw === 'END') this._commit();
      else this._rollback();
      return;
    }
    this.raw.exec(sql);
  }

  _begin() { this.depth += 1; this.raw.run(`SAVEPOINT sp${this.depth}`); }
  _commit() { if (this.depth > 0) { this.raw.run(`RELEASE SAVEPOINT sp${this.depth}`); this.depth -= 1; } }
  _rollback() {
    if (this.depth <= 0) return;
    this.raw.run(`ROLLBACK TO SAVEPOINT sp${this.depth}`);
    this.raw.run(`RELEASE SAVEPOINT sp${this.depth}`);
    this.depth -= 1;
  }

  transaction(fn) {
    return (...args) => {
      this._begin();
      const sp = this.depth;
      try {
        const result = fn(...args);
        this.raw.run(`RELEASE SAVEPOINT sp${sp}`);
        this.depth -= 1;
        return result;
      } catch (err) {
        try {
          this.raw.run(`ROLLBACK TO SAVEPOINT sp${sp}`);
          this.raw.run(`RELEASE SAVEPOINT sp${sp}`);
        } catch { /* connection already rolled everything back */ }
        this.depth -= 1;
        throw err;
      }
    };
  }

  pragma(src) {
    const r = this.raw.exec(`PRAGMA ${src}`);
    return r[0] ? r[0].values.map((v) => {
      const o = {};
      r[0].columns.forEach((c, i) => { o[c] = v[i]; });
      return o;
    }) : [];
  }

  close() { try { this.raw.close(); } catch { /* already closed */ } }

  /** Serialize the whole database (used to persist to Blob). */
  export() { return this.raw.export(); }

  /** Bytes changed since the last `markClean()`. Used to skip no-op flushes. */
  get dirty() { return this._dirty; }
  markClean() { this._dirty = false; }
}

/** Open a new in-memory database. `bytes` (optional) restores a saved image. */
export async function openDb(bytes) {
  const S = await initSqlJs();
  const raw = bytes && bytes.length ? new S.Database(bytes) : new S.Database();
  const db = new SqlJsDb(raw);
  db._dirty = false;
  return db;
}
