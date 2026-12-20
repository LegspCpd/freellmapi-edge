/**
 * Build: turn sql.js' UMD entry into one ESM module the function can import
 * without a node_modules tree.
 *
 * Why: the platform's Node Functions builder choked on the 21 MB that
 * cloud-functions/node_modules/sql.js ships (debug builds, asm builds and zip
 * archives nobody loads) — "Build failed in production mode: The service is no
 * longer running". The runtime needs exactly one thing from that package: the
 * 48 KB `dist/sql-wasm.js` entry. Its WASM bytes are already embedded as base64
 * by build/embed-sql-wasm.js and passed in through `wasmBinary`, so the entry
 * never touches the file system.
 *
 * What this does:
 *   1. read node_modules/sql.js/dist/sql-wasm.js
 *   2. drop the trailing UMD shim (the `module.exports` / AMD / CommonJS
 *      dispatch), which references `module` and `exports` — identifiers that do
 *      not exist when the platform builds the functions into an iife
 *   3. patch the Node-only branches of the emscripten glue (see PATCHES): they
 *      reference `module`, bare `require()`, `__dirname` and `fs` at module
 *      scope, none of which exist under the platform's iife build
 *   4. add `export default` so the entry is a plain ESM module
 *
 * Output: cloud-functions/lib/sqljs-entry.js (ESM). Regenerate whenever
 * cloud-functions/package.json bumps sql.js: the generated header records the
 * version it was cut from and the runtime refuses a mismatch.
 *
 * Usage (from the repo root, with sql.js installed — it is a devDependency,
 * so run `npm ci` in cloud-functions WITHOUT --omit=dev first):
 *   node edgeone-deploy/build/embed-sqljs-entry.js
 */

const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PKG_DIR = path.join(REPO, 'cloud-functions', 'node_modules', 'sql.js');
const SRC = path.join(PKG_DIR, 'dist', 'sql-wasm.js');
const OUT = path.join(REPO, 'cloud-functions', 'lib', 'sqljs-entry.js');

if (!fs.existsSync(SRC)) {
  console.error(`[embed-sqljs-entry] ${SRC} not found. sql.js is a devDependency (the runtime uses the generated lib/sqljs-entry.js). Run: cd cloud-functions && npm ci`);
  process.exit(1);
}

const UMD_TAIL = '// This bit below is copied almost exactly from what you get when you use the MODULARIZE=1 flag with emcc';

/**
 * Each patch: [label, exact source snippet, replacement]. Every one must match
 * exactly once — a sql.js upgrade that changes any of them fails the build
 * instead of shipping an entry that throws at module scope on the platform.
 *
 * The runtime never needs these branches: the WASM bytes arrive through
 * `wasmBinary`, and the DB lives in memory (`new SQL.Database()`), so no file
 * or stdin access happens.
 */
const PATCHES = [
  // initSqlJs undefines the CommonJS `module` so the emcc export shim cannot
  // clobber its own modularization. Nothing reads `module` afterwards.
  ['undefine module', '        module = undefined;\n', '        // module = undefined  (patched out: not an identifier under iife)\n'],
  // Node detection branch: loads fs/path, uses __dirname, defines the sync /
  // async wasm readers with fs.readFileSync, and exports through `module`.
  // Keep the branch (the `ca` flag is read elsewhere for randomBytes) but make
  // every Node-only identifier safe.
  [
    'node fs require',
    'if(ca){var fs=require("fs");require("path");D=__dirname+"/";',
    'if(ca){var fs=undefined;D="";',
  ],
  [
    'node sync wasm reader',
    'Fa=a=>{a=Ga(a)?new URL(a):a;return fs.readFileSync(a)};Ea=async a=>{a=Ga(a)?new URL(a):a;return fs.readFileSync(a,void 0)};',
    'Fa=a=>{throw "sync wasm read is unavailable (wasmBinary is passed in)"};Ea=async a=>{throw "async wasm read is unavailable (wasmBinary is passed in)"};',
  ],
  // `"undefined"!=typeof module&&(module.exports=f)` -> drop the export.
  [
    'node module export',
    '"undefined"!=typeof module&&(module.exports=f);',
    '',
  ],
  // getRandomValues under Node: `require("crypto").randomFillSync` -> the
  // standard WebCrypto path works on the platform (globalThis.crypto).
  [
    'node crypto require',
    'hb=()=>{if(ca){var a=require("crypto");return b=>a.randomFillSync(b)}return b=>crypto.getRandomValues(b)}',
    'hb=()=>b=>crypto.getRandomValues(b)',
  ],
];

const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));
const raw = fs.readFileSync(SRC, 'utf8');

const cut = raw.indexOf(UMD_TAIL);
if (cut < 0) {
  console.error(`[embed-sqljs-entry] FAILED: UMD tail marker not found in ${SRC} (sql.js ${pkg.version}); the entry layout changed, update UMD_TAIL`);
  process.exit(1);
}

let body = raw.slice(0, cut);
// The entry is declared as `var initSqlJs = function (moduleConfig) {`; keep
// the var (the emscripten glue references initSqlJsPromise at module scope) and
// add the ESM export at the end.
if (!/^var initSqlJs = function/m.test(body)) {
  console.error('[embed-sqljs-entry] FAILED: `var initSqlJs = function` declaration not found; update this script');
  process.exit(1);
}
body = body.replace(/\s+$/, '\n');

for (const [label, from, to] of PATCHES) {
  const hits = body.split(from).length - 1;
  if (hits !== 1) {
    console.error(`[embed-sqljs-entry] FAILED: patch "${label}" matched ${hits} times (expected 1) in sql.js ${pkg.version}; the glue changed, update PATCHES`);
    process.exit(1);
  }
  body = body.replace(from, to);
}
// Nothing below may mention the identifiers that do not exist under iife.
// Comments are stripped first: the shell-pre.js prose talks about `module`.
const code = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
for (const bad of [/\brequire\s*\(/, /\b__dirname\b/, /(?<!\.)\bmodule\b/, /(?<!\.)\bexports\b/, /\bprocess\.exit\b/]) {
  const m = code.match(bad);
  if (m) {
    const at = code.lastIndexOf('\n', m.index) + 1;
    console.error(`[embed-sqljs-entry] FAILED: ${m[0]} survives after patching: ${code.slice(at, at + 160).trim()}`);
    process.exit(1);
  }
}

const header = `/**
 * sql.js entry point as a plain ESM module. GENERATED FILE — do not edit.
 *
 * Source: sql.js ${pkg.version}, dist/sql-wasm.js (${raw.length} bytes), with
 * the trailing UMD dispatch removed and \`export default\` added by
 * edgeone-deploy/build/embed-sqljs-entry.js. The WebAssembly binary is NOT in
 * here: lib/sql-wasm-b64.js carries it, and lib/sqlite.js passes it in through
 * \`wasmBinary\`.
 *
 * Regenerate with: node edgeone-deploy/build/embed-sqljs-entry.js
 */
export const SQLJS_VERSION = ${JSON.stringify(pkg.version)};

`;

fs.writeFileSync(OUT, `${header}${body}\nexport default initSqlJs;\n`, 'utf8');
console.log(`[embed-sqljs-entry] sql.js ${pkg.version} -> ${path.relative(REPO, OUT)} (${fs.statSync(OUT).size} bytes, ${PATCHES.length} patches)`);
