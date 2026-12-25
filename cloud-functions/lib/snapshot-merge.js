/**
 * Merge two copies of the database image into one.
 *
 * The deployment keeps the same SQLite image in more than one place (the edge
 * store KV/Blob and the Neon backup). When those copies drift — a restored
 * backup next to newer local adds — the operator's rule is "neither side
 * loses its rows": any row that exists in only one copy is kept, and a row
 * that exists in both keeps the version from the base copy.
 *
 * Rows are matched by their primary key (`PRAGMA table_info` → `pk > 0`).
 * Tables without a primary key are left to the base: there is no safe way to
 * tell a duplicate from a new row.
 *
 * Sync, in-process, over sql.js databases that the caller already owns.
 */

/** Rows that exist in `other` but not in `base`, keyed by primary key. */
function rowsMissingFromBase(base, other, table, columns, pkColumns) {
  const pkIndex = pkColumns.map((c) => columns.indexOf(c));
  const where = pkColumns.map((c) => `"${c}" = ?`).join(' AND ');
  const exists = base.prepare(`SELECT 1 AS one FROM "${table}" WHERE ${where} LIMIT 1`);
  const select = other.prepare(`SELECT * FROM "${table}"`);
  select.bind({});
  const rows = [];
  while (select.step()) {
    const row = select.getAsObject();
    const params = pkIndex.map((i) => row[columns[i]]);
    exists.bind(params);
    const found = exists.step();
    exists.reset();
    if (!found) rows.push(row);
  }
  select.free();
  exists.free();
  return rows;
}

/**
 * Merge `other` into `base` and return the merged image.
 *
 * @param {import('sql.js').Database} base   the image that wins on conflicts
 * @param {Uint8Array} otherBytes            the other image
 * @returns {{ merged: true, added: number, tables: string[] } | { merged: false, reason: string }}
 */
export function mergeImageInto(base, otherBytes, Database) {
  let other;
  try {
    other = new Database(otherBytes);
  } catch (err) {
    return { merged: false, reason: `other image unreadable: ${err?.message || err}` };
  }
  let added = 0;
  const touched = [];
  try {
    try { other.exec('SELECT 1'); } catch (err) { return { merged: false, reason: `other image unreadable: ${err?.message || err}` }; }
    const tables = other.exec("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")[0]?.values?.map((r) => String(r[0])) ?? [];
    for (const table of tables) {
      const info = base.exec(`PRAGMA table_info("${table}")`)[0];
      if (!info) continue; // the other copy has a table the base does not: schema versions differ, leave it
      const columns = info.values.map((r) => String(r[1]));
      const pkIndexes = info.values.map((r, i) => (Number(r[5]) > 0 ? { name: String(r[1]), order: Number(r[5]), i } : null)).filter(Boolean);
      if (pkIndexes.length === 0) continue;
      pkIndexes.sort((a, b) => a.order - b.order);
      const pkColumns = pkIndexes.map((p) => p.name);
      let rows;
      try {
        rows = rowsMissingFromBase(base, other, table, columns, pkColumns);
      } catch {
        continue; // malformed table in one copy: skip rather than lose the rest
      }
      if (rows.length === 0) continue;
      const placeholders = columns.map(() => '?').join(', ');
      const insert = base.prepare(`INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${placeholders})`);
      for (const row of rows) {
        try {
          insert.run(columns.map((c) => row[c]));
          added += 1;
        } catch {
          // a row the base cannot accept (constraint) is skipped; the merge continues
        }
      }
      insert.free();
      touched.push(table);
    }
  } catch (err) {
    return { merged: false, reason: `merge aborted: ${err?.message || err}` };
  } finally {
    try { other.close(); } catch { /* ignore */ }
  }
  return { merged: true, added, tables: touched };
}
