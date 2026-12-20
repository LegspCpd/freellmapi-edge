/**
 * The single Node Functions entry for the whole site.
 *
 * EdgeOne Makers registers a route for every file under cloud-functions/ that
 * exports a handler (`onRequest`/`onRequestGet`/…), and bundles each of those
 * entries separately. One catch-all is therefore the only shape that costs one
 * bundle instead of one per path: every non-static request — `/api/*`,
 * `/v1/*`, `/v1beta/*`, `/mcp`, `/healthz` — lands here and lib/handler.js
 * routes it. Static assets (the dashboard) keep priority over this function,
 * so `/` and `/assets/*` are still served by the platform, not by us.
 *
 * Note the alias: lib/handler.js exports `handleRequest`, not `onRequest`, so
 * the builder does not ALSO register that library file as a route of its own.
 */
export { handleRequest as onRequest } from './lib/handler.js';
