/**
 * Build script for the EdgeOne Makers panel (Git) build.
 *
 * 1. Bundle the original server into cloud-functions/lib/original-app.mjs
 *    (build/bundle-original.js) so the copy below can never be stale.
 * 2. Resolve the access token (env EDGEONE_ACCESS_TOKEN with the strength
 *    gate; else derived from EDGEONE_TOKEN_SECRET; else random).
 * 3. Assemble `.deploy/` as the static site root:
 *      index.html                    the official dashboard (client/dist)
 *      assets/…                      the dashboard's hashed bundles
 *      edgeone.json                  response headers
 * 4. Write this build's secret into cloud-functions/lib/build-secret.js
 *    so the runtime derives exactly the token printed below.
 * 5. Print the token as the LAST lines of the build log.
 *
 * The functions are NOT copied into the output directory. The platform CLI
 * resolves `cloud-functions/` (or `node-functions/`) against process.cwd(),
 * i.e. the REPO ROOT, after the build script has run, and bundles each route
 * file itself (see Dte() in the edgeone CLI). A second copy under .deploy/
 * only doubled what the function builder had to ingest.
 *
 * The function's runtime dependencies (Neon driver, pages-blob) are installed
 * by the build command with `npm ci --omit=dev` in REPO/cloud-functions;
 * sql.js is a devDependency only — the runtime uses the vendored
 * lib/sqljs-entry.js + lib/sql-wasm-b64.js instead of the 21 MB package.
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
const BUILD_SECRET = path.join(SRC, 'lib', 'build-secret.js');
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

/** Put the empty stub back over cloud-functions/lib/build-secret.js.
 *
 *  Only for non-CI builds: the platform's builder bundles cloud-functions/
 *  AFTER this script exits, so in CI the embedded value has to stay. On a
 *  developer's machine nothing bundles it afterwards and a real secret would
 *  be left in a tracked file, so the stub is restored. A no-op when the build
 *  embedded nothing (pinned token / EDGEONE_ACCESS_TOKEN). */
function restoreSecretStub(embedded) {
  if (process.env.CI || !embedded) return;
  fs.writeFileSync(
    BUILD_SECRET,
    "/** Source stub (always empty in git). build/build.js writes the build's\n *  real secret here in place while assembling the deploy, and restores this\n *  empty stub when it finishes — never commit a non-empty value. */\nexport const BUILD_SECRET = '';\n",
    'utf8',
  );
}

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

  // The functions stay where they are: the platform CLI bundles
  // cloud-functions/ from the repo root itself. Nothing is copied here.

  // Embed this build's secret so the runtime derives exactly the token printed
  // below. The committed file is an empty stub; the build rewrites it in
  // place, and the platform CLI bundles cloud-functions/ only AFTER this
  // script exits, so the value must survive until then. On a developer's
  // machine that would leave a real secret in a tracked file, so a non-CI
  // build restores the empty stub on exit (see restoreSecretStub).
  // A manual or pinned token build embeds nothing: the env var is the token.
  const embedded = resolved.secret || '';
  fs.writeFileSync(
    BUILD_SECRET,
    `export const BUILD_SECRET = '${embedded}';\n`,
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
    // A copy beside the functions as well: the catch-all function answers deep
    // dashboard routes (/models, /keys) with this file, and it can only read
    // what cloudFunctions.nodejs.includeFiles shipped into the function output.
    // (It cannot be included straight from .deploy — the platform's glob skips
    // dot-directories.)
    fs.copyFileSync(path.join(CLIENT_DIST, 'index.html'), path.join(SRC, 'lib', 'dashboard-index.html'));
  } else {
    fs.writeFileSync(path.join(OUT, 'index.html'), `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>freellmapi-edge</title></head>
<body><h1>freellmapi-edge</h1><p>API gateway is live. See <code>/</code> for the endpoint list.</p></body></html>
`, 'utf8');
  }

  // Response headers for the API surface: never cache a proxied answer — plus
  // the function settings the Node Functions build reads. Same values as the
  // repo-root edgeone.json so a direct upload of .deploy behaves like the Git
  // build: includeFiles is what puts original-app.mjs where the function can
  // import it (see the lazy specifier in cloud-functions/lib/legacy-app.js).
  fs.writeFileSync(path.join(OUT, 'edgeone.json'), `${JSON.stringify({
    headers: [
      { source: '/v1/*', headers: [{ key: 'Cache-Control', value: 'no-store' }] },
      { source: '/api/*', headers: [{ key: 'Cache-Control', value: 'no-store' }] },
    ],
    cloudFunctions: {
      nodejs: {
        includeFiles: [
          'cloud-functions/lib/original-app.mjs',
          'cloud-functions/lib/dashboard-index.html',
        ],
        maxDuration: 120,
      },
    },
  }, null, 2)}\n`, 'utf8');

  // The function builder installs the runtime dependencies it finds in the
  // DEPLOY ROOT manifest and splits those packages out of the bundle; a bare
  // `import '@edgeone/pages-blob'` with no root manifest fails the whole
  // function build ("Func build failed"). cloud-functions/package.json alone
  // is not read for that, so the same two packages are declared here.
  const fnPkg = JSON.parse(fs.readFileSync(path.join(SRC, 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(OUT, 'package.json'), `${JSON.stringify({
    name: 'freellmapi-edge-site',
    private: true,
    version: fnPkg.version || '1.0.0',
    dependencies: fnPkg.dependencies || {},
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
  if (r) {
    console.log(`[build] ${r.files} files, ${r.bytes} bytes -> ${r.outDir}`);
    printToken(r);
  }
  restoreSecretStub(r ? r.secret : '');
})();
