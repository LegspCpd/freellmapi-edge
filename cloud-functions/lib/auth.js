/**
 * Access-token logic, shared by the build script (which embeds a per-build
 * secret in the uploaded bundle and prints the matching token at the end of
 * the build log) and the runtime (which verifies requests).
 *
 * Runtime resolution order (loadToken in cloud-functions/[[default]].js):
 *   1. EDGEONE_ACCESS_TOKEN env var, user-specified. Must pass the strength
 *      gate: at least 10 chars, with an English letter, a digit and a symbol.
 *   2. EDGEONE_TOKEN_SECRET env var, a secret the deployer pins.
 *   3. A secret rotated through POST /api/token/rotate, stored in Blob.
 *   4. The build secret embedded in the bundle by build/build.js. The build
 *      log prints the token derived from it, so the printed token is the one
 *      the deployed gateway accepts.
 *   5. A random secret persisted in Blob, only for a bundle built without one.
 *
 * Token format: exactly 32 characters: an English letter, a digit, a symbol,
 * then 29 base62 characters, derived with SHA-256 from the secret.
 *
 * Note: the build secret sits in the uploaded bundle, so anyone who can read
 * the bundle can derive the token. Pin EDGEONE_ACCESS_TOKEN for a deployment
 * whose artifacts are not private.
 */

import crypto from 'node:crypto';

export const MIN_LEN = 10;
export const TOKEN_LEN = 32;

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
const ALPHABET = LETTERS + DIGITS;
/** Characters for the symbol slot; the strength gate counts these as symbols. */
const SYMBOL_CHARS = '!@#$%^&*()=+[]{};';
/** Everything a token may contain: printable ASCII minus space, quotes, backslash, backquote. */
const ALLOWED = new Set([...ALPHABET, ...SYMBOL_CHARS, ...'-_.:,?/']);
const SYMBOLS = new Set([...SYMBOL_CHARS]);

export function strengthOk(token) {
  if (typeof token !== 'string') return false;
  if (token.length < MIN_LEN || token.length > 256) return false;
  let letter = false;
  let digit = false;
  let symbol = false;
  for (const ch of token) {
    if (!ALLOWED.has(ch)) return false;
    if ((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z')) letter = true;
    else if (ch >= '0' && ch <= '9') digit = true;
    else if (SYMBOLS.has(ch)) symbol = true;
  }
  return letter && digit && symbol;
}

/** Deterministic 32-char token from a secret (paths 2, 4 and 5). */
export function deriveToken(secret) {
  const bytes = crypto.createHash('sha256').update(`${secret}:freellmapi-edgeone:v2`).digest();
  const out = [
    LETTERS[bytes[0] % LETTERS.length],
    DIGITS[bytes[1] % DIGITS.length],
    SYMBOL_CHARS[bytes[2] % SYMBOL_CHARS.length],
  ];
  for (let i = 3; i < TOKEN_LEN; i += 1) out.push(ALPHABET[bytes[i] % ALPHABET.length]);
  return out.join('');
}

export function randomSecret() {
  return crypto.randomBytes(24).toString('hex'); // 48 hex chars = 192 bits
}

/**
 * Resolve the token for this build. Returns { token, source, secret }.
 * `secret` is the value the build embeds; it is null when the runtime reads
 * its token from an env var instead, so nothing is embedded.
 * Throws when EDGEONE_ACCESS_TOKEN is set but fails the strength gate.
 */
export function resolveToken(env = process.env) {
  const manual = env && env.EDGEONE_ACCESS_TOKEN;
  if (manual !== undefined && manual !== null && String(manual).trim() !== '') {
    const t = String(manual);
    if (!strengthOk(t)) {
      throw new Error(
        `EDGEONE_ACCESS_TOKEN failed the strength gate: need ${MIN_LEN}-256 chars with at least one English letter, `
        + `one digit and one symbol (${SYMBOL_CHARS}); no spaces or quotes`,
      );
    }
    return { token: t, source: 'EDGEONE_ACCESS_TOKEN (manual)', secret: null };
  }
  const pinned = env && env.EDGEONE_TOKEN_SECRET;
  if (pinned !== undefined && pinned !== null && String(pinned).trim() !== '') {
    const pinnedSecret = String(pinned);
    return { token: deriveToken(pinnedSecret), source: 'derived from EDGEONE_TOKEN_SECRET', secret: null };
  }
  const built = randomSecret();
  return {
    token: deriveToken(built),
    source: 'build secret (random per build, embedded in the bundle)',
    secret: built,
  };
}

export function sha256Hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

/** Constant-time comparison of two strings via their SHA-256 digests. */
export function tokenMatches(presented, expected) {
  return crypto.timingSafeEqual(
    Buffer.from(sha256Hex(presented), 'hex'),
    Buffer.from(sha256Hex(expected), 'hex'),
  );
}

/** The account the dashboard signs in with (EDGEONE_LOGIN_EMAIL, else a fixed
 *  operator address). */
export function loginEmail(env) {
  const raw = env && env.EDGEONE_LOGIN_EMAIL ? String(env.EDGEONE_LOGIN_EMAIL) : 'operator@edgeone';
  return raw.trim().toLowerCase();
}

/** The password the dashboard signs in with.
 *
 *  EDGEONE_LOGIN_PASSWORD is the intended source; without it the deploy-time
 *  access token doubles as the password so a fresh deployment is never locked
 *  out. The same string is what the ported app stores as the operator's local
 *  password, so the dashboard's "type your password again" dialogs (reveal a
 *  key, export keys) accept what the operator actually knows.
 */
export function loginPassword(env, token) {
  const fromEnv = env && env.EDGEONE_LOGIN_PASSWORD ? String(env.EDGEONE_LOGIN_PASSWORD) : '';
  return fromEnv || token || '';
}
