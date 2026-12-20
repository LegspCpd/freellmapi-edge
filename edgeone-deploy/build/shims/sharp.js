/**
 * sharp shim for the EdgeOne port.
 *
 * The original image pipeline (lib/image-normalize.ts, services/media.ts)
 * lazy-loads `sharp`, a native addon, and already degrades correctly when it
 * is missing: `cpuCanRunSharp()` gates every use, and callers throw a clear
 * MediaError when no decoder is available. On EdgeOne Node Functions no
 * native addon can be installed, so this shim takes sharp's place and
 * reports "unavailable" the same way a missing binary would — which is a
 * supported, tested path in the original (see services/media.test.ts
 * "requires a compatible image decoder").
 *
 * It is aliased at bundle time (build/bundle-original.js), so the original
 * sources are untouched.
 */

export default function sharp() {
  const err = new Error('sharp is not available on the EdgeOne runtime (no native addons)');
  err.code = 'ERR_SHARP_UNAVAILABLE';
  throw err;
}

// The original probes `sharp.format` / `sharp.versions` on some paths.
sharp.format = {};
sharp.versions = { sharp: 'edgeone-shim' };
sharp.cache = () => sharp;
sharp.concurrency = () => sharp;
sharp.counters = () => ({ queue: 0, processing: 0 });
sharp.simd = () => false;
sharp.blockmap = () => false;
sharp.trim = () => sharp;
