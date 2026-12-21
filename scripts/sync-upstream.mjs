#!/usr/bin/env node
/**
 * Pull the official upstream into this fork and rebuild the EdgeOne deployment.
 *
 * The port keeps the original's logic intact: `server/src` is bundled verbatim
 * into the function (cloud-functions/lib/original-app.mjs) and the dashboard is
 * the official client build. So "update the edge layer" starts with "update the
 * official source", which is exactly this script:
 *
 *   node scripts/sync-upstream.mjs            fetch + merge upstream, rebuild
 *   node scripts/sync-upstream.mjs --check    only report how far behind we are
 *   node scripts/sync-upstream.mjs --no-build skip the rebuild/regenerate step
 *
 * It refuses to merge when the working tree is dirty, and it stops on conflicts
 * so the operator can resolve them (the EdgeOne files are never touched by
 * upstream, so a conflict there means something needs a look).
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const REPO = path.resolve(__dirname, '..');
const UPSTREAM = 'https://github.com/tashfeenahmed/freellmapi.git';
const args = new Set(process.argv.slice(2));

function git(...rest) {
  return execFileSync('git', rest, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function run(cmd, cmdArgs) {
  execFileSync(cmd, cmdArgs, { cwd: REPO, stdio: 'inherit' });
}

try {
  git('remote', 'get-url', 'upstream');
} catch {
  git('remote', 'add', 'upstream', UPSTREAM);
  console.log(`[sync] added upstream remote ${UPSTREAM}`);
}

console.log('[sync] fetching upstream…');
git('fetch', 'upstream', 'main');

const behind = git('rev-list', '--count', 'HEAD..upstream/main');
const head = git('rev-parse', '--short', 'HEAD');
const theirs = git('rev-parse', '--short', 'upstream/main');
console.log(`[sync] HEAD ${head}, upstream/main ${theirs}, ${behind} commit(s) to merge`);

if (args.has('--check')) process.exit(0);
if (behind === '0') {
  console.log('[sync] already up to date');
  process.exit(0);
}

const dirty = git('status', '--porcelain');
if (dirty) {
  console.error('[sync] working tree is dirty — commit or stash first:\n' + dirty);
  process.exit(1);
}

console.log('[sync] merging upstream/main…');
try {
  git('merge', 'upstream/main', '--no-edit');
} catch (err) {
  console.error('[sync] merge stopped (conflicts?). Resolve them, then rerun with --no-build.');
  if (err.stdout) console.error(err.stdout);
  if (err.stderr) console.error(err.stderr);
  process.exit(2);
}

if (args.has('--no-build')) process.exit(0);

// The function bundles server/src and serves the official client build, so both
// artifacts have to be regenerated after every merge.
console.log('[sync] reinstalling dependencies…');
run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci']);
console.log('[sync] rebuilding the dashboard…');
run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build', '-w', 'client']);
console.log('[sync] regenerating the bundled backend + deploy tree…');
run(process.execPath, [path.join('edgeone-deploy', 'build', 'build.js')]);

const left = git('status', '--porcelain');
if (left) console.log('[sync] artifacts changed, commit them:\n' + left);
console.log('[sync] done — run the edge suite next: (cd edgeone-deploy && node --experimental-test-module-mocks --test test/*.test.mjs)');
