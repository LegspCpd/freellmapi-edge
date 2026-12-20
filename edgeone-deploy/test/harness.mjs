/**
 * Shared test harness for the EdgeOne gateway.
 *
 * Node's `mock.module` is process-global: two test files that each mock
 * `@edgeone/pages-blob` end up sharing the first mock's closure, which
 * silently mixes their stores. So the memory Blob lives here and every
 * test file imports it.
 *
 * The in-memory Store mirrors the real SDK's surface: get / set / setJSON /
 * delete / list, with the `type` and `consistency` options.
 */

import { mock } from 'node:test';

export const memStores = new Map(); // namespace -> Map(key -> string)

export function memStore(name) {
  if (!memStores.has(name)) memStores.set(name, new Map());
  const m = memStores.get(name);
  return {
    async set(key, value) { m.set(key, typeof value === 'string' ? value : JSON.stringify(value)); },
    async setJSON(key, value) { m.set(key, JSON.stringify(value)); },
    async get(key, opts = {}) {
      if (!m.has(key)) return null;
      const raw = m.get(key);
      return opts.type === 'json' ? JSON.parse(raw) : raw;
    },
    async delete(key) { m.delete(key); },
    async list({ prefix = '', limit = Infinity } = {}) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort();
      return { blobs: keys.slice(0, limit).map((key) => ({ key, etag: '' })), directories: [] };
    },
  };
}

mock.module('@edgeone/pages-blob', {
  namedExports: { getStore: (name) => memStore(name), listStores: async () => ({ stores: [] }) },
});

/** A fixed stand-in for the build secret.
 *
 * cloud-functions/lib/build-secret.js is an empty stub in the source tree:
 * build/build.js writes the real per-build secret into the uploaded copy
 * only. Both test files mock that module with THIS value so the build-token
 * path is exercised, and so both derive the same token from it. */
export const BUILD_SECRET = 'd4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f';

mock.module('../cloud-functions/lib/build-secret.js', {
  exports: { BUILD_SECRET },
});

/** Clear every namespace and the cached Store instances. */
export function resetStores(reset) {
  memStores.clear();
  if (reset) reset();
}
