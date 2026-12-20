// EdgeOne Node Function route entry: v1beta/[[default]].js
// Re-exports the dispatcher only (entry files must stay auxiliary-free).
// Both the named onRequest and the default export are provided: the Node.js
// Functions runtime looks for a default export, while local tests import onRequest.
export { onRequest, default } from '../lib/handler.js';
