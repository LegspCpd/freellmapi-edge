/**
 * Build script for the EdgeOne Makers panel (Git) build.
 *
 * 1. Bundle the original server into cloud-functions/lib/original-app.mjs
 *    (build/bundle-original.js) so the copy below can never be stale.
 * 2. Resolve the access token (env EDGEONE_ACCESS_TOKEN with the strength
 *    gate; else derived from EDGEONE_TOKEN_SECRET; else random).
 * 3. Assemble `.deploy/` as a site root:
 *      index.html                    the official dashboard (client/dist)
 *      assets/…                      the dashboard's hashed bundles
 *      cloud-functions/index.js      route entry files (re-export onRequest)
 *      cloud-functions/api/[[default]].js
 *      cloud-functions/v1/[[default]].js  … (v1beta, mcp)
 *      cloud-functions/lib/handler.js   the catch-all Node Function
 *      cloud-functions/lib/*.js      gateway + legacy-app modules
 *      cloud-functions/node_modules/…  runtime deps (installed by the panel
 *                                     build command, see the copyDir(SRC) note)
 *      edgeone.json                  response headers
 * 4. Print the token as the LAST lines of the build log.
 *
 * The platform scans the OUTPUT directory for a top-level `cloud-functions/`
 * folder: with the functions one level down (edgeone-deploy/cloud-functions)
 * it treats the project as pure static and never deploys them. The output
 * directory therefore gets a top-level `cloud-functions/`.
 *
 * The function's runtime dependencies (sql.js, Neon driver, pages-blob) are
 * installed by the build command with `npm ci` in REPO/cloud-functions; the
 * builder only copies that tree into the output, it does not install.
 *
 * Usage (from the repo root):
 *   node edgeone-deploy/build/build.js                 build + print token
 *   node edgeone-deploy/build/build.js --print-token   print token only (no build)
 *   node edgeone-deploy/build/build.js --no-client     skip the dashboard bundle
 *   node edgeone-deploy/build/build.js --no-bundle     skip the server bundle step
 *
 * Exit codes: 0 ok, 2 weak/invalid EDGEONE_ACCESS_TOKEN, 3 file too large,
 * 4 the dashboard bundle is missing and --no-client was not passed,
 * 5 the original-server bundle failed.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const REPO = path.resolve(ROOT, '..');
const SRC = path.join(REPO, 'cloud-functions');
const OUT = path.join(ROOT, '.deploy');
const FUNCTIONS_OUT = path.join(OUT, 'cloud-functions');
const CLIENT_DIST = path.join(REPO, 'client', 'dist');
const BUNDLE_SCRIPT = path.join(__dirname, 'bundle-original.js');
const BUNDLED_MODULE = path.join(SRC, 'lib', 'original-app.mjs');
const MAX_FILE_BYTES = 25 * 1024 * 1024; // per-file cap of the direct upload UI

// The runtime token module is ESM; load it through a data URL so this
// CommonJS script can share the exact same derivation and strength gate.
async function loadAuth() {
  const src = fs.readFileSync(path.join(SRC, 'lib', 'auth.js'), 'utf8');
  return import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
}

function rmrf(p) { fs.rmSync(p, { recursive: true, force: true }); }

function collect(dir, base = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...collect(path.join(dir, e.name), rel));
    else out.push({ abs: path.join(dir, e.name), rel });
  }
  return out;
}

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const f of collect(from)) {
    const dest = path.join(to, ...f.rel.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(f.abs, dest);
  }
}

/** Build the official dashboard SPA into client/dist. */
function buildClient() {
  console.log('[build] building the official dashboard (client/dist)…');
  execFileSync('npm', ['run', 'build', '-w', 'client'], {
    cwd: REPO,
    stdio: 'inherit',
    shell: true,
  });
}

/** Regenerate the bundled original server before it is copied into .deploy.
 *  copyDir() takes cloud-functions as the source of truth, so without this
 *  step a stale lib/original-app.mjs would ship whatever the last manual run
 *  of build/bundle-original.js happened to produce. --no-bundle skips it.
 *  Only the esbuild artifacts are affected: nothing else reads the bundle. */
function bundleOriginal() {
  if (!fs.existsSync(BUNDLE_SCRIPT)) {
    console.log('[build] no build/bundle-original.js, skipping the server bundle step');
    return true;
  }
  console.log('[build] bundling the original server (cloud-functions/lib/original-app.mjs)…');
  try {
    execFileSync(process.execPath, [BUNDLE_SCRIPT], { cwd: ROOT, stdio: 'inherit' });
  } catch (err) {
    console.error(`[build] the original-server bundle failed: ${err?.message || err}`);
    process.exitCode = 5;
    return false;
  }
  if (!fs.existsSync(BUNDLED_MODULE)) {
    console.error(`[build] bundling succeeded but ${BUNDLED_MODULE} is missing`);
    process.exitCode = 5;
    return false;
  }
  return true;
}

async function build({ withClient = true, withBundle = true } = {}) {
  if (withBundle && !bundleOriginal()) return null;
  const auth = await loadAuth();
  let resolved;
  try {
    resolved = auth.resolveToken(process.env);
  } catch (err) {
    console.error(`[build] ${err.message}`);
    process.exitCode = 2;
    return null;
  }
  if (!auth.strengthOk(resolved.token)) {
    // Only reachable if the derivation itself is broken: fail loudly.
    console.error('[build] internal error: generated token failed its own strength gate');
    process.exitCode = 2;
    return null;
  }

  rmrf(OUT);
  fs.mkdirSync(OUT, { recursive: true });

  // Node Functions tree (source of truth), including the vendored deps and the
  // route entry files. The platform scans the OUTPUT directory for a
  // top-level `cloud-functions/`; placing them one level down makes it treat
  // the project as pure static (no functions deployed). Route entry files
  // (index.js, api/[[default]].js, v1/[[default]].js, ...) re-export
  // onRequest, which is how the platform derives the routes.
  copyDir(SRC, FUNCTIONS_OUT);

  // Embed this build's secret so the runtime derives exactly the token printed
  // below. The source keeps an empty stub; only the uploaded copy is rewritten.
  // A manual or pinned token build embeds nothing: the env var is the token.
  const embedded = resolved.secret || '';
  fs.writeFileSync(
    path.join(FUNCTIONS_OUT, 'lib', 'build-secret.js'),
    `export const BUILD_SECRET = '${embedded}';
`,
    'utf8',
  );

  // The official dashboard SPA, served as static assets.
  if (withClient) {
    if (!fs.existsSync(path.join(CLIENT_DIST, 'index.html'))) buildClient();
    if (!fs.existsSync(path.join(CLIENT_DIST, 'index.html'))) {
      console.error('[build] the dashboard bundle is missing (client/dist/index.html)');
      process.exitCode = 4;
      return null;
    }
    copyDir(CLIENT_DIST, OUT);
    console.log('[build] dashboard bundle copied from client/dist');
  } else {
    fs.writeFileSync(path.join(OUT, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>freellmapi-edge</title></head>
<body><h1>freellmapi-edge</h1><p>API gateway is live. See <code>/</code> for the endpoint list.</p></body></html>
`, 'utf8');
  }

  // Response headers for the API surface: never cache a proxied answer.
  fs.writeFileSync(path.join(OUT, 'edgeone.json'), `${JSON.stringify({
    headers: [
      { source: '/v1/*', headers: [{ key: 'Cache-Control', value: 'no-store' }] },
      { source: '/api/*', headers: [{ key: 'Cache-Control', value: 'no-store' }] },
    ],
  }, null, 2)}\n`, 'utf8');

  const files = collect(OUT);
  let bytes = 0;
  let largest = 0;
  for (const f of files) {
    const size = fs.statSync(f.abs).size;
    bytes += size;
    if (size > largest) largest = size;
  }
  if (largest > MAX_FILE_BYTES) {
    console.error(`[build] a file exceeds the ${MAX_FILE_BYTES} byte upload cap`);
    process.exitCode = 3;
    return null;
  }

  return { ...resolved, files: files.length, bytes, outDir: OUT };
}

function printToken(resolved) {
  console.log('');
  console.log('================ ACCESS TOKEN ================');
  console.log(resolved.token);
  console.log('==============================================');
  console.log(`source: ${resolved.source}`);
}

(async () => {
  const auth = await loadAuth();
  const args = new Set(process.argv.slice(2));
  if (args.has('--print-token')) {
    if (!process.env.EDGEONE_ACCESS_TOKEN && !process.env.EDGEONE_TOKEN_SECRET) {
      console.error('[build] --print-token needs EDGEONE_ACCESS_TOKEN or EDGEONE_TOKEN_SECRET. Without one, the token exists only inside the build that embeds it: run a full build instead.');
      process.exitCode = 2;
      return;
    }
    try {
      printToken(auth.resolveToken(process.env));
    } catch (err) {
      console.error(err.message);
      process.exitCode = 2;
    }
    return;
  }
  const r = await build({
    withClient: !args.has('--no-client'),
    withBundle: !args.has('--no-bundle'),
  });
  if (!r) return;
  console.log(`[build] ${r.files} files, ${r.bytes} bytes -> ${r.outDir}`);
  printToken(r);
})();
