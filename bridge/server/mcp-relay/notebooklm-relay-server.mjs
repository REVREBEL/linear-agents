import fs from 'node:fs/promises';
import http from 'node:http';
import { checkNotebookLmLiveAdmission } from './notebooklm-live-admission.mjs';
import { loadNotebookLmScope } from './notebooklm-scope.mjs';
import { createNotebookLmCapabilityAuthenticator } from './notebooklm-capability.mjs';
import { createNotebookLmCapabilityStore } from './notebooklm-capability-store.mjs';
import { createNotebookLmMcpProxy } from './notebooklm-proxy.mjs';
import { createNotebookLmMcpRoute } from './notebooklm-route.mjs';

const SOCKET = '/run/notebooklm-relay/mcp.sock';
const REGISTRY_PATH = process.env.NOTEBOOKLM_REGISTRY_PATH ||
  '/opt/services/agent-bridge/agents/registry.json';
const UPSTREAM_URL = process.env.NOTEBOOKLM_UPSTREAM_URL ||
  'http://127.0.0.1:9420/mcp';

const registry = JSON.parse(await fs.readFile(REGISTRY_PATH, 'utf8'));
const capabilityStore = createNotebookLmCapabilityStore({ readOnly: true });
const capabilityAuthority = createNotebookLmCapabilityAuthenticator({
  capabilityStore,
  registry,
  verifyLiveJob: checkNotebookLmLiveAdmission,
  loadRegistry: async () => JSON.parse(await fs.readFile(REGISTRY_PATH, "utf8")),
});
const proxy = createNotebookLmMcpProxy({ upstreamUrl: UPSTREAM_URL, loadScope: loadNotebookLmScope });
const route = createNotebookLmMcpRoute({ capabilityAuthority, proxy });

const server = http.createServer(async (request, response) => {
  let url;
  try {
    url = new URL(request.url, 'http://127.0.0.1');
  } catch {
    response.writeHead(400, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify({ error: 'INVALID_REQUEST_TARGET' }));
    return;
  }
  if (url.pathname === '/health' && request.method === 'GET') {
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(JSON.stringify({ status: 'ok', socket: SOCKET }));
    return;
  }
  try {
    if (!await route(request, response, { url })) {
      response.writeHead(404, { 'Cache-Control': 'no-store' });
      response.end();
    }
  } catch {
    if (!response.headersSent) {
      response.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      response.end(JSON.stringify({ error: 'NOTEBOOKLM_RELAY_FAILURE' }));
    } else {
      response.destroy();
    }
  }
});
server.headersTimeout = 15_000;
server.requestTimeout = 210_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 32;
server.on('clientError', (_error, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});
// systemd owns the listening socket and its root-controlled parent.
if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== '1')
  throw Error('NOTEBOOKLM_RELAY_SOCKET_ACTIVATION_REQUIRED');
server.listen({fd: 3}, () => {
  console.log('NotebookLM relay listening on its protected Unix socket.');
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
