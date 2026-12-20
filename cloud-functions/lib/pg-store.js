/**
 * Neon (serverless Postgres) document store for the EdgeOne port.
 *
 * Implements the same surface lib/store.js uses on the Blob namespaces
 * (get / set / setJSON / delete / list), so every caller stays unchanged.
 * Each document is one row in freellm_documents, keyed by (namespace, key),
 * stored as TEXT. JSON encoding happens here, as it does for the Blob adapter.
 *
 * It uses the Neon HTTP driver: one fetch per query, no TCP socket, so it
 * runs inside the EdgeOne Node Function runtime.
 */

import { neon } from '@neondatabase/serverless';

const TABLE = 'freellm_documents';

/** One driver handle per connection string, with its one-time schema setup. */
const clients = new Map();

function clientFor(url) {
  let entry = clients.get(url);
  if (!entry) {
    entry = { sql: neon(url), ready: null };
    clients.set(url, entry);
  }
  return entry;
}

/** Run one query. The table is created on first use per instance; a failed
 *  setup is retried on the next call instead of being cached. */
function query(url, text, params = []) {
  const entry = clientFor(url);
  if (!entry.ready) {
    entry.ready = entry.sql.query(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (
         ns TEXT NOT NULL,
         key TEXT NOT NULL,
         value TEXT NOT NULL,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         PRIMARY KEY (ns, key)
       )`,
      [],
    ).catch((err) => {
      entry.ready = null;
      throw err;
    });
  }
  return entry.ready.then(() => entry.sql.query(text, params));
}

/** A Blob-shaped store for one namespace, backed by Neon. */
export function pgStore(url, ns) {
  const set = async (key, value) => {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    await query(
      url,
      `INSERT INTO ${TABLE} (ns, key, value, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (ns, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [ns, key, raw],
    );
  };

  return {
    set,
    setJSON: (key, value) => set(key, JSON.stringify(value)),

    async get(key, opts = {}) {
      const rows = await query(url, `SELECT value FROM ${TABLE} WHERE ns = $1 AND key = $2`, [ns, key]);
      if (rows.length === 0) return null;
      return opts.type === 'json' ? JSON.parse(rows[0].value) : rows[0].value;
    },

    async delete(key) {
      await query(url, `DELETE FROM ${TABLE} WHERE ns = $1 AND key = $2`, [ns, key]);
    },

    async list({ prefix = '', limit = 1000 } = {}) {
      const cap = Math.min(Math.max(1, Number(limit) || 1000), 1000);
      const rows = await query(
        url,
        `SELECT key FROM ${TABLE}
          WHERE ns = $1 AND left(key, length($2::text)) = $2::text
          ORDER BY key LIMIT $3`,
        [ns, prefix, cap],
      );
      return { blobs: rows.map((r) => ({ key: r.key, etag: '' })), directories: [] };
    },
  };
}
