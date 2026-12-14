import fs from 'node:fs/promises';
import http from 'node:http';
import { createNotebookLmCapabilityAuthenticator } from './notebooklm-capability.mjs';
import { createNotebookLmCapabilityStore } from './notebooklm-capability-store.mjs';
import { createNotebookLmMcpProxy } from './notebooklm-proxy.mjs';
import { createNotebookLmMcpRoute } from './notebooklm-route.mjs';

const HOST = process.env.NOTEBOOKLM_RELAY_HOST || '127.0.0.1';
const PORT = Number(process.env.NOTEBOOKLM_RELAY_PORT || 9430);
const REGISTRY_PATH = process.env.NOTEBOOKLM_REGISTRY_PATH ||
  '/opt/services/agent-bridge/agents/registry.json';
const UPSTREAM_URL = process.env.NOTEBOOKLM_UPSTREAM_URL ||
  'http://127.0.0.1:9420/mcp';

if (HOST !== '127.0.0.1' || !Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) {
  throw Error('NOTEBOOKLM_RELAY_MUST_BIND_TO_LOOPBACK');
}
const registry = JSON.parse(await fs.readFile(REGISTRY_PATH, 'utf8'));
const capabilityStore = createNotebookLmCapabilityStore({ readOnly: true });
const capabilityAuthority = createNotebookLmCapabilityAuthenticator({
  capabilityStore,
  registry,
});
const proxy = createNotebookLmMcpProxy({ upstreamUrl: UPSTREAM_URL });
const route = createNotebookLmMcpRoute({ capabilityAuthority, proxy });

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  if (url.pathname === '/health' && request.method === 'GET') {
    response.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(JSON.stringify({ status: 'ok', bind: HOST, port: PORT }));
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
server.listen(PORT, HOST, () => {
  console.log('NotebookLM relay listening on ' + HOST + ':' + PORT);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
