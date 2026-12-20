/**
 * Dashboard sessions: signed, expiring JWTs (HS256), issued by /api/auth/login.
 *
 * The browser dashboard does not accept a static secret any more. The operator
 * signs in with the account and password configured on the deployment
 * (`EDGEONE_LOGIN_EMAIL` / `EDGEONE_LOGIN_PASSWORD`), and gets a JWT that the
 * gateway verifies on every /api request. The signing key comes from
 * `EDGEONE_JWT_SECRET`, else `EDGEONE_TOKEN_SECRET`, else the per-deploy token
 * secret — so a redeploy with the same env keeps existing sessions valid, and a
 * rotation invalidates them.
 *
 * Signed with node:crypto HMAC rather than Web Crypto: the gateway runs on the
 * Node Functions runtime and needs this synchronously, and the token is only
 * ever verified here.
 */

import crypto from 'node:crypto';

const ALG = 'HS256';
const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;

function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function sign(data, secret) {
  return crypto.createHmac('sha256', secret).update(data).digest('base64url');
}

/** Build a session token for `email`. */
export function signSession(email, secret, { ttlSeconds = DEFAULT_TTL_SECONDS, now = Date.now() } = {}) {
  const header = b64url(JSON.stringify({ alg: ALG, typ: 'JWT' }));
  const payload = b64url(JSON.stringify({
    sub: String(email || ''),
    iat: Math.floor(now / 1000),
    exp: Math.floor(now / 1000) + ttlSeconds,
  }));
  const body = `${header}.${payload}`;
  return `${body}.${sign(body, secret)}`;
}

/** Verify a session token: the payload on success, null on any failure. */
export function verifySession(token, secret, { now = Date.now() } = {}) {
  if (typeof token !== 'string' || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  let head;
  try {
    head = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  } catch { return null; }
  if (!head || head.alg !== ALG) return null;
  const expected = sign(`${header}.${payload}`, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch { return null; }
  if (!claims || typeof claims.exp !== 'number') return null;
  if (claims.exp * 1000 <= now) return null;
  return claims;
}

/** True when `token` is shaped like a JWT we issued (three dot-separated parts). */
export function looksLikeSession(token) {
  return typeof token === 'string' && token.split('.').length === 3;
}
