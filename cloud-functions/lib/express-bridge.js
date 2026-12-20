/**
 * Web Request/Response  ->  Express bridge for the EdgeOne port.
 *
 * The original backend is an Express 5 app with 31 routers. EdgeOne Node
 * Functions hand us a WHATWG `Request` and want a WHATWG `Response`. Rather
 * than re-implement Express's `req`/`res` semantics (SSE backpressure,
 * `res.on('close')` abort detection, `req.socket`, body-parser limits,
 * `req.ip` trust-proxy), this bridge runs the ORIGINAL app on a loopback
 * `node:http` server inside the function isolate and forwards the web
 * request to it as a real HTTP/1.1 exchange. Every byte of Express behaviour
 * is then the real thing, not an approximation.
 *
 * Stream shape is preserved end to end: the client's request body is piped
 * into the upstream socket, and the upstream response's body is piped into
 * the returned `Response` as a `ReadableStream`, so `res.write()` chunks
 * (SSE `data:` frames) reach the caller as they are written.
 *
 * One server per isolate, bound to 127.0.0.1 on an ephemeral port, created
 * lazily on first request and reused for the isolate's lifetime.
 */

import http from 'node:http';
import { Agent } from 'node:http';

// A dedicated agent that NEVER consults the environment/system proxy.
// The default globalAgent honours HTTP_PROXY and the Windows system proxy,
// which would send this loopback hop out to a proxy (and it fails, or worse
// succeeds against the wrong host). This bridge must always talk to 127.0.0.1
// directly.
const directAgent = new Agent({ keepAlive: false, maxSockets: 64 });

/** Statuses a web Response may not carry a body for. */
const NULL_BODY_STATUS = new Set([204, 205, 304]);

let server = null;
let serverReady = null;
let base = '';

// Hop-by-hop headers (RFC 7230 §6.1) plus the transport headers node sets
// itself. Never forwarded in either direction.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

// Inbound forwarding headers are dropped and re-derived. Caller-supplied
// X-Forwarded-For / X-Real-IP would otherwise let a remote client claim to be
// loopback: the original decides locality from the RIGHT-most forwarded hop
// together with the socket peer (server/src/lib/loopback.ts), and this bridge
// always connects from 127.0.0.1. Only the platform's own attestation
// (ctx.clientIp) is trusted; with none available the socket stays loopback and
// locality is withheld, which is the safe direction.
const FORWARD_RE = /^(x-forwarded-|forwarded$|x-real-ip$|x-cluster-client-ip$|cf-connecting-ip$|true-client-ip$|fastly-client-ip$|x-azure-clientip$|x-appengine-remote-ip$|backend-proxy-real-ip$)/i;

/** Headers the original reads to decide "is this HTTPS / who is the client". */
function forwardMetaHeaders(webRequest, ctx, credential) {
  const url = new URL(webRequest.url);
  const ip = clientIp(webRequest, ctx);
  const h = {};
  for (const [k, v] of webRequest.headers) {
    const lower = k.toLowerCase();
    if (HOP_BY_HOP.has(lower) || FORWARD_RE.test(lower)) continue;
    if (credential && (lower === 'authorization' || lower === 'x-dashboard-token')) continue;
    h[k] = v;
  }
  // The gateway already validated the access token, possibly from `?token=` or
  // `X-API-Token`. The original reads `Authorization: Bearer` (proxy unified
  // key) and `Authorization`/`x-dashboard-token` (requireAuth), so present the
  // accepted credential in the forms it understands. Without this a caller that
  // used ?token= would pass the gate and then hit the app's own 401.
  if (credential) {
    h.authorization = `Bearer ${credential}`;
    h['x-dashboard-token'] = credential;
  }
  // Express derives req.hostname / req.protocol / req.ip from these.
  h.host = url.host;
  h['x-forwarded-host'] = url.host;
  h['x-forwarded-proto'] = url.protocol.replace(':', '');
  if (ip) {
    h['x-forwarded-for'] = ip;
    h['x-real-ip'] = ip;
  }
  return h;
}

/** The real client address, in order of trustworthiness.
 *
 *  ctx.clientIp is platform-attested; forwarded headers are caller-supplied
 *  and are only a fallback for local runs. Ordering matters: the original
 *  decides locality from the RIGHT-most forwarded hop plus the socket
 *  (server/src/lib/loopback.ts), so a caller that could inject its own
 *  X-Forwarded-For here could otherwise claim to be loopback. */
function clientIp(webRequest, ctx) {
  const attested = ctx && ctx.clientIp;
  if (attested) return String(attested).trim();
  const forwarded = webRequest.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return webRequest.headers.get('x-real-ip') || '';
}

/** Start (or reuse) the loopback server that hosts the Express app. */
export async function ensureServer(expressApp) {
  if (server) return { server, base };
  if (!serverReady) {
    serverReady = new Promise((resolve, reject) => {
      const s = http.createServer(expressApp);
      // Keep-alive is pointless inside one isolate-to-itself hop and keeps
      // sockets from lingering past the request.
      s.keepAliveTimeout = 1000;
      s.headersTimeout = 10_000;
      s.requestTimeout = 0; // streaming responses may run for minutes
      s.on('clientError', (err, socket) => {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      });
      s.on('error', reject);
      s.listen(0, '127.0.0.1', () => {
        const { port } = s.address();
        base = `http://127.0.0.1:${port}`;
        server = s;
        // The internal listener must never hold the process open: an EdgeOne
        // isolate should stay free to freeze between requests, and a test run
        // has to exit. Incoming sockets are unref'd for the same reason.
        s.unref();
        s.on('connection', (sock) => sock.unref());
        resolve(s);
      });
    }).catch((err) => { serverReady = null; throw err; });
  }
  await serverReady;
  return { server, base };
}

/**
 * Read the inbound request body as bytes, whatever shape the platform hands us.
 *
 * EdgeOne's `context.request` answers the standard Body methods (`json()`,
 * `text()`, `arrayBuffer()`) but its `.body` is a platform object, so anything
 * that expects a web ReadableStream has to go through those methods instead.
 */
async function readRequestBodyBytes(webRequest) {
  if (typeof webRequest.arrayBuffer === 'function' && !webRequest.bodyUsed) {
    try {
      return Buffer.from(await webRequest.arrayBuffer());
    } catch { /* fall through to the raw hints below */ }
  }
  const raw = webRequest._rawBodyBuffer;
  if (raw) return Buffer.from(raw);
  if (typeof webRequest.body === 'string') return Buffer.from(webRequest.body);
  return Buffer.alloc(0);
}

/**
 * Send one web request through the Express app over the loopback socket.
 *
 * Uses node:http.request rather than fetch so the request body is piped
 * (never buffered) and so a client abort reaches Express as a real socket
 * close — `res.on('close')` is how the original stops writing SSE.
 *
 * @param {Request} webRequest   the platform request
 * @param {object} expressApp    the original `createApp()` result
 * @param {object} ctx           the function context (clientIp, waitUntil)
 * @returns {Promise<Response>}
 */
export async function handleViaExpress(webRequest, expressApp, ctx = {}, credential = '') {
  const { base } = await ensureServer(expressApp);
  const url = new URL(webRequest.url);
  const port = Number(new URL(base).port);
  const headers = forwardMetaHeaders(webRequest, ctx, credential);
  const hasBody = webRequest.method !== 'GET' && webRequest.method !== 'HEAD' && webRequest.method !== 'OPTIONS'
    && (Boolean(webRequest.body) || Boolean(webRequest.headers.get('content-length')));

  return await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: webRequest.method,
      path: `${url.pathname}${url.search}`,
      headers,
      agent: directAgent, // never the system/env proxy for a loopback hop
    }, (res) => {
      // Everything here has to settle `resolve`/`reject`: a throw inside this
      // callback used to leave the promise pending forever, and the platform
      // answered the hung request with a 504 after its own timeout.
      try {
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (HOP_BY_HOP.has(k) || k === 'date') continue;
          if (Array.isArray(v)) v.forEach((x) => out.append(k, x));
          else out.set(k, v);
        }
        const init = { status: res.statusCode, statusText: res.statusMessage, headers: out };
        // 204/205/304 must not carry a body at all, and `new Response(stream,
        // { status: 204 })` throws instead of ignoring it — every Express route
        // that ends with `res.status(204).end()` (revoking a URL token, for
        // one) depended on this.
        if (NULL_BODY_STATUS.has(res.statusCode)) {
          res.resume();
          resolve(new Response(null, init));
          return;
        }
        const stream = new ReadableStream({
          start(controller) {
            res.on('data', (chunk) => controller.enqueue(new Uint8Array(chunk)));
            res.on('end', () => controller.close());
            res.on('error', (err) => controller.error(err));
          },
          cancel() { req.destroy(); res.destroy(); },
        });
        resolve(new Response(stream, init));
      } catch (err) {
        req.destroy();
        reject(err);
      }
    });

    req.on('error', reject);

    if (hasBody) {
      // Buffered, not piped: EdgeOne hands the function a request whose
      // `.body` is the platform's own object rather than a web ReadableStream,
      // and `Readable.fromWeb()` rejects it outright ("The readableStream
      // argument must be an instance of ReadableStream"). `arrayBuffer()` goes
      // through the same path `request.json()` does, so it works everywhere a
      // handler can read a body at all. Request bodies here are provider
      // payloads (kilobytes); the response side stays streamed.
      readRequestBodyBytes(webRequest).then((bytes) => {
        req.end(bytes);
      }, (err) => req.destroy(err));
    } else {
      req.end();
    }
  });
}

/** Test hook: close the loopback server. */
export async function _closeServer() {
  if (!server) return;
  const s = server;
  server = null; serverReady = null; base = '';
  await new Promise((r) => s.close(r));
  s.closeAllConnections?.();
}
