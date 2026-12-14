import fs from 'node:fs/promises';
import { createNotebookLmCapabilityStore } from './notebooklm-capability-store.mjs';
import { startNotebookLmCapabilityAuthorityServer } from './notebooklm-capability-authority-http.mjs';

const secret = process.env.NOTEBOOKLM_AUTHORITY_SECRET;
const registryPath = process.env.NOTEBOOKLM_REGISTRY_PATH ||
  '/opt/services/agent-bridge/agents/registry.json';
const registry = JSON.parse(await fs.readFile(registryPath, 'utf8'));
const capabilityStore = createNotebookLmCapabilityStore({ readOnly: false });
const server = await startNotebookLmCapabilityAuthorityServer({
  capabilityStore,
  registry,
  loadRegistry: async () => JSON.parse(await fs.readFile(registryPath, "utf8")),
  secret,
  socketPath: process.env.NOTEBOOKLM_AUTHORITY_SOCKET ||
    '/run/notebooklm-authority/authority.sock',
  socketGroup: process.env.NOTEBOOKLM_AUTHORITY_SOCKET_GROUP || 'agent-bridge',
});
console.log('NotebookLM capability authority listening on its private Unix socket.');
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
