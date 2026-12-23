/**
 * EdgeOne Makers KV as a storage backend, behind the same tiny interface the
 * Blob store exposes (`get` / `set` / `setJSON` / `delete` / `list`).
 *
 * Two things shape this adapter:
 *
 *  - KV keys accept only letters, digits and underscores (≤ 512 B), while the
 *    store's keys are paths like `req/2026/12/23/<ts>-<id>.json`. Every key is
 *    therefore escaped character by character (`_` + two hex digits for
 *    anything outside [A-Za-z0-9]), which is deterministic, collision-free and
 *    keeps prefixes working: a prefix stays a prefix because the escape is
 *    per-character and adds no separator.
 *
 *  - `list()` pages 256 keys at a time and returns `{ complete, cursor, keys }`
 *    (the docs also show `blobs`/`{key}` in places), so the adapter loops and
 *    normalises both shapes to `{ blobs: [{ key }] }`.
 *
 * The binding is a global (or `context.env.KV`) object with
 * `get`/`put`/`delete`/`list`; `bindKv()` does the resolution and a one-time
 * write/read/delete probe, because the platform only documents KV for Edge
 * Functions — in Node Functions the binding may simply not be there, and that
 * must degrade to Blob rather than break every request.
 */

const SAFE = /[A-Za-z0-9]/;
const ESCAPED = /_([0-9a-f]{4})/g;

/** Escape a store key into the KV key alphabet. Fixed-width escapes (`_xxxx`)
 *  keep the mapping reversible, which `list()` needs: it hands back store keys,
 *  not KV keys. */
export function encodeKvKey(key) {
  let out = '';
  for (const ch of String(key)) {
    if (SAFE.test(ch)) out += ch;
    else out += `_${ch.codePointAt(0).toString(16).padStart(4, '0')}`;
  }
  return out;
}

/** Inverse of encodeKvKey. */
export function decodeKvKey(key) {
  return String(key).replace(ESCAPED, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
}

/** Wrap one KV namespace as a store for one logical table. */
export function kvStore(kv, ns) {
  const prefixOf = (p) => encodeKvKey(`${ns}/${p}`);
  const full = (key) => encodeKvKey(`${ns}/${key}`);

  return {
    async get(key, { type = 'text' } = {}) {
      const value = await kv.get(full(key), { type: type === 'json' ? 'json' : 'text' });
      if (value === undefined || value === null) return null;
      if (type === 'text' && typeof value !== 'string') return String(value);
      return value;
    },

    async set(key, value) {
      await kv.put(full(key), String(value));
    },

    async setJSON(key, value) {
      await kv.put(full(key), JSON.stringify(value));
    },

    async delete(key) {
      await kv.delete(full(key));
    },

    async list({ prefix = '', limit = 1000 } = {}) {
      const wanted = Math.min(Math.max(1, Number(limit) || 1000), 1000);
      const nsPrefix = encodeKvKey(`${ns}/`);
      const keys = [];
      let cursor;
      // KV pages at 256 keys per call.
      for (;;) {
        const page = await kv.list({ prefix: prefixOf(prefix), limit: Math.min(256, Math.max(1, wanted - keys.length)), cursor });
        const pageKeys = ((page && (page.keys || page.blobs)) || []).map((k) => k.name ?? k.key ?? String(k));
        keys.push(...pageKeys);
        if (keys.length >= wanted) break;
        if (!page || page.complete || !page.cursor) break;
        cursor = page.cursor;
      }
      // Callers of list() address rows with store keys, so decode back out of
      // the KV alphabet (and drop the namespace prefix the adapter added).
      return {
        blobs: keys.slice(0, wanted).map((k) => ({
          key: decodeKvKey(k.startsWith(nsPrefix) ? k.slice(nsPrefix.length) : k),
        })),
      };
    },
  };
}

/**
 * Resolve the KV binding named `KV` (also accepts `my_kv`, the name the docs
 * use) from the global scope or from `context.env`, then prove it works with a
 * write/read/delete probe. Returns null when there is no binding or it cannot
 * be used from this runtime.
 */
export async function bindKv(env) {
  const candidates = [];
  for (const name of ['KV', 'my_kv']) {
    try {
      // eslint-disable-next-line no-eval
      const globalValue = (0, eval)(`typeof ${name} === 'undefined' ? undefined : ${name}`);
      if (globalValue) candidates.push(globalValue);
    } catch { /* no global */ }
    if (env && typeof env === 'object' && env[name]) candidates.push(env[name]);
  }
  const kv = candidates.find((c) => c && typeof c.get === 'function' && typeof c.put === 'function');
  if (!kv) return null;

  const probe = `freellm_probe_${Date.now()}`;
  try {
    await kv.put(probe, 'ok');
    const back = await kv.get(probe, { type: 'text' });
    await kv.delete(probe);
    if (back !== 'ok') return null;
  } catch {
    return null;
  }
  return kv;
}
