import fs from 'node:fs/promises';
import http from 'node:http';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const TOKEN_HASH = /^[a-f0-9]{64}$/;
const ACTIVE_STATES = new Set(['launching', 'running']);
const APPROVED_AGENTS = new Set(['antigravity', 'chatgpt-cli', 'gemini']);
const APPROVED_TOOLS = new Set([
  'notebook_list', 'notebook_describe', 'source_list', 'source_read',
  'source_search', 'chat_ask', 'chat_start', 'chat_status', 'chat_cancel',
]);

function profileFor(registry, agentId) {
  const agent = registry?.agents?.find(item => item?.id === agentId);
  const workerName = agent?.worker?.deployedName;
  const grants = agent?.executionPolicy?.security?.mcpToolAllowlist;
  if (!APPROVED_AGENTS.has(agentId) || typeof workerName !== 'string' ||
      !/^[a-z0-9-]{1,128}$/.test(workerName) || !Array.isArray(grants)) return null;
  const allowedTools = grants.filter(value => typeof value === 'string' &&
    value.startsWith('notebooklm/')).map(value => value.slice('notebooklm/'.length))
    .filter(value => APPROVED_TOOLS.has(value));
  return allowedTools.length ? { workerName, allowedTools } : null;
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 64 * 1024) throw Error('NOTEBOOKLM_AUTHORITY_REQUEST_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function send(response, status, value) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

export function createNotebookLmCapabilityAuthorityServer({
  capabilityStore, registry, loadRegistry = async () => registry, secret, now = () => Date.now(),
  maxTtlMs = 12 * 60 * 60_000, replayWindowMs = 30_000,
} = {}) {
  if (typeof capabilityStore?.put !== 'function' ||
      typeof capabilityStore?.get !== 'function' ||
      typeof capabilityStore?.revoke !== 'function' ||
      !Array.isArray(registry?.agents) || typeof secret !== 'string' ||
      Buffer.byteLength(secret) < 32 || typeof now !== 'function') {
    throw TypeError('NOTEBOOKLM_AUTHORITY_SERVER_CONFIGURATION_REQUIRED');
  }
  const nonces = new Map();

  function authenticate(request, body) {
    const timestamp = request.headers['x-notebooklm-authority-timestamp'];
    const nonce = request.headers['x-notebooklm-authority-nonce'];
    const suppliedHex = request.headers['x-notebooklm-authority-signature'];
    const timestampMs = Number(timestamp);
    if (!Number.isSafeInteger(timestampMs) || Math.abs(now() - timestampMs) > replayWindowMs ||
        typeof nonce !== 'string' || !UUID.test(nonce) ||
        typeof suppliedHex !== 'string' || !/^[a-f0-9]{64}$/.test(suppliedHex) ||
        nonces.has(nonce)) return false;
    const digest = createHash('sha256').update(body).digest('hex');
    const expected = createHmac('sha256', secret).update([
      timestamp, nonce, request.method, request.url, digest,
    ].join('\n')).digest();
    const supplied = Buffer.from(suppliedHex, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return false;
    nonces.set(nonce, timestampMs + replayWindowMs);
    for (const [key, expiry] of nonces) if (expiry < now()) nonces.delete(key);
    return true;
  }

  async function handle(request, response) {
    let body;
    try { body = await readBody(request); }
    catch (error) { send(response, 413, { error: error.message }); return; }
    if (!authenticate(request, body)) {
      send(response, 401, { error: 'NOTEBOOKLM_AUTHORITY_AUTHENTICATION_FAILED' });
      return;
    }
    const pathname = new URL(request.url, 'http://localhost').pathname;
    try {
      if (request.method === 'POST' && pathname === '/v1/capabilities') {
        const record = JSON.parse(body || '{}');
        const profile = profileFor(await loadRegistry(), record.agent);
        const issuedAt = record.issuedAt;
        const expiresAt = record.expiresAt;
        if (!profile || record.workerName !== profile.workerName ||
            !UUID.test(record.capabilityId || '') || !TOKEN_HASH.test(record.tokenHash || '') ||
            typeof record.jobKey !== 'string' || !record.jobKey.startsWith(record.agent + ':') ||
            !UUID.test(record.agentSessionId || '') || !UUID.test(record.organizationId || '') ||
            typeof record.issueId !== 'string' || !record.issueId ||
            !ACTIVE_STATES.has(record.jobState) ||
            !Number.isSafeInteger(issuedAt) || issuedAt > now() + 5_000 ||
            !Number.isSafeInteger(expiresAt) || expiresAt <= now() ||
            expiresAt <= issuedAt || expiresAt - issuedAt > maxTtlMs ||
            record.revokedAt != null) {
          send(response, 403, { error: 'NOTEBOOKLM_CAPABILITY_RECORD_NOT_AUTHORIZED' });
          return;
        }
        if (await capabilityStore.get(record.capabilityId)) {
          send(response, 409, { error: 'NOTEBOOKLM_CAPABILITY_ALREADY_EXISTS' });
          return;
        }
        const stored = await capabilityStore.put({
          ...record,
          allowedTools: profile.allowedTools,
          authorityIssuedAt: now(),
        });
        send(response, 201, { record: stored });
        return;
      }
      if (request.method === 'POST' && pathname === '/v1/revoke-matching') {
        const { jobKey, reason } = JSON.parse(body || '{}');
        if (jobKey !== null && (typeof jobKey !== 'string' || !jobKey || jobKey.length > 4096)) {
          send(response, 400, { error: 'INVALID_JOB_KEY' });
          return;
        }
        const count = await capabilityStore.revokeMatching(jobKey, { reason, at: now() });
        send(response, 200, { count });
        return;
      }
      const renewal = pathname.match(/^\/v1\/capabilities\/([a-f0-9-]{36})\/renew$/);
      if (request.method === 'POST' && renewal) {
        const {expiresAt} = JSON.parse(body || '{}');
        if (!Number.isSafeInteger(expiresAt) || expiresAt > now() + maxTtlMs) return send(response,400,{error:'INVALID_RENEWAL'});
        const renewed = await capabilityStore.renew(renewal[1], {at:now(),expiresAt});
        return send(response,200,{renewed});
      }
      const revokeMatch = pathname.match(/^\/v1\/capabilities\/([a-f0-9-]{36})\/revoke$/);
      if (request.method === 'POST' && revokeMatch) {
        const options = JSON.parse(body || '{}');
        const revoked = await capabilityStore.revoke(revokeMatch[1], {
          reason: options.reason || 'execution_ended',
          at: Number.isSafeInteger(options.at) ? options.at : now(),
        });
        send(response, 200, { revoked });
        return;
      }
      const getMatch = pathname.match(/^\/v1\/capabilities\/([a-f0-9-]{36})$/);
      if (request.method === 'GET' && getMatch) {
        const record = await capabilityStore.get(getMatch[1]);
        if (!record) { send(response, 404, { error: 'NOTEBOOKLM_CAPABILITY_NOT_FOUND' }); return; }
        send(response, 200, { record });
        return;
      }
      send(response, 404, { error: 'NOTEBOOKLM_AUTHORITY_ROUTE_NOT_FOUND' });
    } catch (error) {
      send(response, 400, { error: error.message || 'NOTEBOOKLM_AUTHORITY_REQUEST_INVALID' });
    }
  }

  const server = http.createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: 'NOTEBOOKLM_AUTHORITY_INTERNAL_ERROR' });
      else response.destroy();
    });
  });
  return Object.freeze({ server, handle });
}

export async function startNotebookLmCapabilityAuthorityServer({
  socketPath = '/run/notebooklm-authority/authority.sock',
  socketGroup = 'agent-bridge',
  ...options
} = {}) {
  const { server } = createNotebookLmCapabilityAuthorityServer(options);
  await fs.rm(socketPath, { force: true });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  const groupLine = (await fs.readFile('/etc/group', 'utf8')).split('\n')
    .find(line => line.split(':')[0] === socketGroup);
  if (!groupLine) throw Error('NOTEBOOKLM_AUTHORITY_SOCKET_GROUP_MISSING');
  const gid = Number(groupLine.split(':')[2]);
  await fs.chown(socketPath, process.getuid(), gid);
  await fs.chmod(socketPath, 0o660);
  return server;
}
