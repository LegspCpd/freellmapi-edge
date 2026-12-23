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
 * Resolve a bound KV namespace, whatever the operator named it.
 *
 * The docs bind namespaces as globals (`my_kv`, `KV`); a Node Function may also
 * see them on `context.env` or on the context itself. Rather than insist on one
 * name, every candidate from those three places is inspected and the first
 * object that quacks like KV (get + put) is probed with a write/read/delete
 * round trip — a binding that resolves but cannot be used from this runtime
 * must drop out instead of failing every request.
 *
 * Returns `{ kv, source, probes, error }`, where `probes` lists what was seen
 * (handy in /healthz?deep=1) so "not bound" is distinguishable from "bound but
 * unusable".
 */
export async function probeKv(env, context) {
  const seen = [];
  const candidates = [];

  const consider = (value, source) => {
    if (!value || typeof value !== 'object') return;
    const get = typeof value.get === 'function';
    const put = typeof value.put === 'function';
    const list = typeof value.list === 'function';
    if (!get && !put) return;
    seen.push(`${source}:get=${get},put=${put},list=${list}`);
    if (get && put) candidates.push({ value, source });
  };

  // Bindings documented as globals, then any other global that looks like KV.
  for (const name of ['KV', 'my_kv']) {
    try {
      const value = (0, eval)(`typeof ${name} === 'undefined' ? undefined : ${name}`);
      consider(value, `global.${name}`);
    } catch { /* not a global */ }
  }
  try {
    const globalNames = Object.keys(globalThis).filter((k) => /kv/i.test(k) && !['KV', 'my_kv'].includes(k));
    for (const name of globalNames.slice(0, 20)) consider(globalThis[name], `globalThis.${name}`);
  } catch { /* ignore */ }

  for (const [scope, source] of [[env, 'env'], [context, 'context'], [context && context.env, 'context.env']]) {
    if (!scope || typeof scope !== 'object') continue;
    for (const [name, value] of Object.entries(scope)) {
      if (!/kv/i.test(name) && !(value && typeof value === 'object' && typeof value.get === 'function' && typeof value.put === 'function')) continue;
      consider(value, `${source}.${name}`);
    }
  }

  if (candidates.length === 0) {
    return { kv: null, source: null, probes: seen, error: seen.length ? 'found but not a KV namespace' : 'no KV binding visible' };
  }

  const probeKey = `freellm_probe_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  for (const candidate of candidates) {
    try {
      await candidate.value.put(probeKey, 'ok');
      // KV is eventually consistent: a read right after the write can legitimately
      // come back empty on an edge node that has not seen it yet. That is not a
      // broken binding — an unusable one throws — so only a thrown error
      // disqualifies it. The replica logic reconciles staleness by rev.
      const back = await candidate.value.get(probeKey, { type: 'text' });
      try { await candidate.value.delete(probeKey); } catch { /* best effort */ }
      if (back === 'ok') return { kv: candidate.value, source: candidate.source, probes: seen, error: null };
      seen.push(`${candidate.source}: write accepted, read came back ${JSON.stringify(back)} (eventual consistency)`);
      return { kv: candidate.value, source: candidate.source, probes: seen, error: null };
    } catch (err) {
      seen.push(`${candidate.source}: probe failed (${err && err.message ? err.message : err})`);
    }
  }
  return { kv: null, source: null, probes: seen, error: 'binding present but unusable from this runtime' };
}

/** Backwards-compatible wrapper: the binding, or null. */
export async function bindKv(env, context) {
  const result = await probeKv(env, context);
  return result.kv;
}
