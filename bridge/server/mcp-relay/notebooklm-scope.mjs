import fs from 'node:fs/promises';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function compileNotebookLmScope(policy, tenantId) {
  if (!policy || policy.version !== 1 || !policy.tenants ||
      typeof policy.tenants !== 'object' || Array.isArray(policy.tenants))
    throw Error('INVALID_NOTEBOOKLM_SCOPE_POLICY');
  const owners = new Map();
  const result = new Map();
  for (const [tenant, notebooks] of Object.entries(policy.tenants)) {
    if (!UUID.test(tenant) || !Array.isArray(notebooks)) throw Error('INVALID_NOTEBOOKLM_SCOPE_POLICY');
    for (const entry of notebooks) {
      if (!UUID.test(entry?.id ?? '') || owners.has(entry.id) ||
          !Array.isArray(entry.conversationIds) ||
          entry.conversationIds.some(id => typeof id !== 'string' || !id || id.length > 256))
        throw Error('INVALID_OR_SHARED_NOTEBOOK_SCOPE');
      owners.set(entry.id, tenant);
      if (tenant === tenantId) result.set(entry.id, new Set(entry.conversationIds));
    }
  }
  return result;
}
export async function loadNotebookLmScope(tenantId, file = '/opt/config/agent-bridge/notebooklm-scope.json') {
  const handle = await fs.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022) || info.size > 1024 * 1024)
      throw Error('UNTRUSTED_NOTEBOOKLM_SCOPE_POLICY');
    return compileNotebookLmScope(JSON.parse(await handle.readFile('utf8')), tenantId);
  } finally { await handle.close(); }
}
