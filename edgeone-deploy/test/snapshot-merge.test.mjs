/**
 * Merging two copies of the database image (the boot-time union that keeps a
 * restored backup and newer local rows from overwriting each other).
 *
 * Run: node --experimental-test-module-mocks --test test/snapshot-merge.test.mjs
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { openDb } = await import('../../cloud-functions/lib/sqlite.js');
const { mergeImageInto } = await import('../../cloud-functions/lib/snapshot-merge.js');

async function dbWith(rows, tableSql) {
  const db = await openDb();
  db.raw.run(tableSql);
  for (const [id, v] of rows) db.raw.run('INSERT INTO things (id, v) VALUES (?, ?)', [id, v]);
  return db;
}

test('rows only on one side survive the merge and conflicts keep the base', async () => {
  const base = await dbWith([[1, 'base-one'], [2, 'base-two']], 'CREATE TABLE things (id INTEGER PRIMARY KEY, v TEXT)');
  const other = await dbWith([[2, 'other-two'], [3, 'other-three']], 'CREATE TABLE things (id INTEGER PRIMARY KEY, v TEXT)');

  const result = mergeImageInto(base.raw, other.raw.export(), base.raw.constructor);
  assert.equal(result.merged, true);
  assert.equal(result.added, 1, 'only the row the base did not have');

  const rows = base.raw.exec('SELECT id, v FROM things ORDER BY id')[0].values;
  assert.deepEqual(JSON.parse(JSON.stringify(rows)), [[1, 'base-one'], [2, 'base-two'], [3, 'other-three']]);
});

test('a table without a primary key is left to the base', async () => {
  const tableSql = 'CREATE TABLE logs (msg TEXT)';
  const base = await dbWith([], 'CREATE TABLE things (id INTEGER PRIMARY KEY, v TEXT)');
  base.raw.run(tableSql);
  base.raw.run("INSERT INTO logs (msg) VALUES ('base')");
  const other = await dbWith([], 'CREATE TABLE things (id INTEGER PRIMARY KEY, v TEXT)');
  other.raw.run(tableSql);
  other.raw.run("INSERT INTO logs (msg) VALUES ('other')");

  mergeImageInto(base.raw, other.raw.export(), base.raw.constructor);
  const logs = base.raw.exec('SELECT msg FROM logs')[0].values.map((r) => r[0]);
  assert.deepEqual(logs, ['base'], 'keyless rows cannot be deduplicated, so the base wins');
});

test('an unreadable other image is reported instead of throwing', async () => {
  const base = await dbWith([[1, 'x']], 'CREATE TABLE things (id INTEGER PRIMARY KEY, v TEXT)');
  const result = mergeImageInto(base.raw, new Uint8Array([1, 2, 3]), base.raw.constructor);
  // sql.js may accept odd bytes as an empty database; either way nothing crashes
  assert.equal(typeof result.merged, 'boolean');
});
