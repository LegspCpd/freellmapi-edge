/**
 * Build: bundle the ORIGINAL server (f:/web/freellmapi-edge/server/src) into
 * one ESM module the EdgeOne function can import.
 *
 * The original is a long-lived Express + better-sqlite3 process. This script
 * does NOT rewrite it: esbuild runs over the real sources so every route,
 * service, provider, migration and lib module lands in the function bundle
 * exactly as written. Only the native image addon is redirected:
 *
 *   sharp -> build/shims/sharp.js (no native addons on the platform; the
 *           original already lazy-loads it and degrades when unavailable)
 *
 * better-sqlite3 is NOT aliased: the original reaches it only through
 * `runtimeRequire('better-sqlite3')` inside its default DbFactory, and the
 * port injects its own factory (the sql.js `Db`) through `connectDb`'s
 * documented `opts.factory` hook instead.
 *
 * undici and socks-proxy-agent are BUNDLED, not external: the EdgeOne Node
 * Functions build resolves imports from cloud-functions/node_modules only, so
 * a bare `await import("undici")` / `"socks-proxy-agent"` fails the deploy
 * build with an unresolved-specifier error. esbuild finds both in the repo
 * node_modules via nodePaths and inlines them; the lazy `await import()` in
 * the proxy code still works (it resolves to the bundled module).
 *
 * Output: cloud-functions/lib/original-app.mjs  (ESM, Node 18 target), with a
 * post-pass that strips every `import.meta.url` literal: the EdgeOne panel
 * builds the uploaded tree into an iife, where `import.meta` is empty and any
 * top-level use throws. All the bundle needs a module URL for is a createRequire
 * base and two `__dirname`s for the disabled static-asset paths, so a constant
 * fake URL is substituted (see POST_IMPORT_META below).
 *
 * Usage (from edgeone-deploy):  node build/bundle-original.js
 */

const fs = require('fs');
const path = require('path');
const esbuild = require(path.resolve(__dirname, '..', '..', 'node_modules', 'esbuild'));

/** Replaced for every `import.meta.url` occurrence in the emitted bundle.
 *
 *  Two kinds of consumer read it, and the form must satisfy both on every
 *  platform (the runtime is Linux, dev boxes may be Windows):
 *
 *   - `createRequire(url)`: accepts an absolute path or a file: URL with an
 *     absolute path; resolves bare specifiers relative to it (used by the
 *     bundled express/debug to load node builtins like 'tty').
 *   - `fileURLToPath(url)`: needs an absolute path in the URL.
 *
 *  `file:///C:/bundle/original-app.mjs` has pathname `/C:/bundle/...`, which
 *  is absolute on POSIX and Windows alike; `fileURLToPath` yields a harmless
 *  non-existent path, and nothing in the bundle reads from it — the
 *  `__dirname` sites feed static-asset paths that `serveStaticAssets=false`
 *  never touches, and the migration/DB `__dirname`s resolve paths that are
 *  overridden by the port (`:memory:` DB, no migrations dir read). */
const FAKE_URL = '"file:///C:/bundle/original-app.mjs"';

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const SERVER = path.join(REPO, 'server', 'src');
const SHIMS = path.join(ROOT, 'build', 'shims');
const OUT = path.join(REPO, 'cloud-functions', 'lib', 'original-app.mjs');

const src = (...p) => JSON.stringify(path.join(SERVER, ...p).replace(/\\/g, '/'));
const ENTRY = `
export { createApp } from ${src('app.ts')};
export { loadConfig } from ${src('lib', 'config.ts')};
export {
  getDb, initDb, connectDb, getDefaultDbPath, getSetting, setSetting,
  getUnifiedApiKey, regenerateUnifiedKey, isKeyStoreDecryptable,
} from ${src('db', 'index.ts')};
export { runMigrationsSync, getMigrationStatuses } from ${src('db', 'migrate', 'runner.ts')};
export { validateSession, verifyCredentials, userCount, createUser, createSession, deleteSession } from ${src('services', 'auth.ts')};
export { startCatalogSync } from ${src('services', 'catalog-sync.ts')};
export { startCooldownProbe } from ${src('services', 'cooldown-probe.ts')};
export { startModelProbe } from ${src('services', 'model-probe.ts')};
export { startCustomModelSync } from ${src('services', 'custom-model-sync.ts')};
export { startBuiltinModelDiscovery, runBuiltinModelDiscovery } from ${src('services', 'builtin-model-discovery.ts')};
export { startBackupScheduler } from ${src('services', 'backups.ts')};
export { startRetentionSweep } from ${src('services', 'request-retention.ts')};
export { generateSetupCode, getSetupCode, setupCodeMatches, clearSetupCode } from ${src('lib', 'setup-code.ts')};
export { restoreProxySettings, flushProxyCache, proxyFetch } from ${src('lib', 'proxy.ts')};
export { backupDbNow } from ${src('lib', 'db-backup.ts')};
export { loadCacheFromDb, getCacheStats, clearCache } from ${src('services', 'cache.ts')};
export { cleanupExpiredCooldowns, setCooldown, isOnCooldown } from ${src('services', 'ratelimit.ts')};
export { applyDeclarativeConfigFromEnv, applyDeclarativeConfig } from ${src('services', 'declarative-config.ts')};
export { initEncryptionKey, isEncryptionKeyInitialized, encrypt, decrypt } from ${src('lib', 'crypto.ts')};
export { installLogRedaction } from ${src('lib', 'log-redaction.ts')};
export { NodeScheduler } from ${src('lib', 'scheduler.ts')};
export { storeActivatedLicense, syncCatalog, applyCatalog, reapplyCachedCatalog } from ${src('services', 'catalog-sync.ts')};
export { runCooldownProbePass } from ${src('services', 'cooldown-probe.ts')};
export { runModelProbePass, probeModel } from ${src('services', 'model-probe.ts')};
export { runCustomModelSync } from ${src('services', 'custom-model-sync.ts')};
export { createBackup, listBackups, restoreBackup, deleteBackup, listTables } from ${src('services', 'backups.ts')};
export { pruneRequestAnalytics, pruneServerLogs } from ${src('services', 'request-retention.ts')};
export { checkAllKeys, startHealthChecker, markKeyHealthyFromRequest } from ${src('services', 'health.ts')};
`;

const entryFile = path.join(ROOT, 'build', '.original-entry.mjs');
fs.writeFileSync(entryFile, ENTRY, 'utf8');

(async () => {
  const t0 = Date.now();
  const result = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node18',
    outfile: OUT,
    alias: { sharp: path.join(SHIMS, 'sharp.js') },
    // Everything is bundled, including undici and socks-proxy-agent: the
    // platform's Node Functions build has only cloud-functions/node_modules,
    // so a bare dynamic import would fail there. Node builtins stay external
    // automatically (platform: 'node').
    nodePaths: [path.join(REPO, 'node_modules')],
    logLevel: 'warning',
    metafile: true,
    // Minified on purpose. The platform rejects a function whose code grows
    // past its own limits, and this one file is most of the bundle: 5.95 MB of
    // readable output becomes ~3.5 MB minified, which is what actually gets
    // imported at runtime. Stack traces keep their function names because
    // keepNames is off only for locals — the entries are all module-level.
    minify: true,
    // The bundle is ESM but carries CJS dependencies (express, body-parser,
    // debug) that call require('tty') etc. esbuild's fallback throws
    // 'Dynamic require of "x" is not supported' without a real require, so
    // create one bound to a fixed URL: import.meta.url is empty under the
    // platform's iife output, so the banner must not reference it.
    banner: {
      js: `import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(${FAKE_URL});\n`,
    },
  });

  // Post-pass: neutralize every remaining `import.meta.url` in the emitted
  // bundle (module-scope __dirname/__filename computations and lazy
  // createRequire bases inside bundled CJS/ESM shims). Checked, not silent:
  // an unexpected import.meta form left behind fails the build.
  let src = fs.readFileSync(OUT, 'utf8');
  const before = (src.match(/import\.meta/g) || []).length;
  src = src.split('import.meta.url').join(FAKE_URL);
  fs.writeFileSync(OUT, src, 'utf8');
  const left = (src.match(/import\.meta/g) || []).length;
  if (left > 0) {
    console.error(`[bundle-original] FAILED: ${left} import.meta sites remain after substitution (had ${before} import.meta.url)`);
    for (const line of src.split('\n')) {
      if (line.includes('import.meta')) console.error(`  ${line.trim().slice(0, 140)}`);
    }
    process.exit(1);
  }
  console.log(`[bundle-original] import.meta.url neutralized: ${before} -> 0`);
  const inputs = Object.keys(result.metafile.inputs).length;
  const bytes = fs.statSync(OUT).size;
  console.log(`[bundle-original] ${inputs} modules -> ${path.relative(REPO, OUT)} (${bytes} bytes) in ${Date.now() - t0} ms`);
  fs.unlinkSync(entryFile);
})().catch((err) => {
  console.error('[bundle-original] FAILED');
  console.error(err.message);
  process.exit(1);
});
