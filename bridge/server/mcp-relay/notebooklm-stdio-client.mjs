import readline from 'node:readline';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const socketPath = process.env.NOTEBOOKLM_MCP_SOCKET || '/run/notebooklm-relay/mcp.sock';
const token = process.env.NOTEBOOKLM_MCP_TOKEN || '';
if (!path.isAbsolute(socketPath) || !token) {
  process.stderr.write('NotebookLM session capability is unavailable.\n');
  process.exit(1);
}

// The socket resides in a root-controlled runtime directory. Verify all
// ancestors and the expected service-owned socket before sending a bearer.
function verifySocket() {
  let current = path.dirname(socketPath);
  while (true) {
    const info = fs.lstatSync(current);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022))
      throw Error('NOTEBOOKLM_RELAY_DIRECTORY_UNTRUSTED');
    if (current === '/') break;
    current = path.dirname(current);
  }
  const info = fs.lstatSync(socketPath);
  const passwd = fs.readFileSync('/etc/passwd', 'utf8');
  const relay = passwd.split('\n').find(line => line.startsWith('notebooklm-relay:'));
  if (!relay || !info.isSocket() || info.uid !== Number(relay.split(':')[2]))
    throw Error('NOTEBOOKLM_RELAY_SOCKET_UNTRUSTED');
}

async function relayRequest({method, headers, body, timeout = 190000}) {
  verifySocket();
  return new Promise((resolve, reject) => {
    const req = http.request({socketPath, path: '/mcp/notebooklm', method, headers,
      signal: AbortSignal.timeout(timeout)}, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) {
          response.destroy(Error('NOTEBOOKLM_RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('aborted', () => reject(Error('NOTEBOOKLM_RESPONSE_ABORTED')));
      response.on('end', () => resolve({
        status: response.statusCode,
        ok: response.statusCode >= 200 && response.statusCode < 300,
        headers: {get: key => response.headers[key.toLowerCase()] || null},
        text: async () => Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

let sessionId = null;
let protocolVersion = null;
let closed = false;
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function emit(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function parseEvents(text) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, ''))
      .join('\n');
    if (data) {
      try { messages.push(JSON.parse(data)); } catch {}
    }
  }
  return messages;
}

async function post(message, { includeSession = true } = {}) {
  const headers = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  };
  if (includeSession && sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (protocolVersion) headers['Mcp-Protocol-Version'] = protocolVersion;
  const response = await relayRequest({
    method: 'POST',
    headers,
    body: JSON.stringify(message),
    timeout: 190_000,
  });
  const nextSession = response.headers.get('mcp-session-id');
  if (nextSession) sessionId = nextSession;
  const text = response.status === 202 ? '' : await response.text();
  let messages = [];
  if (response.headers.get('content-type')?.includes('application/json')) {
    try { messages = [JSON.parse(text)]; } catch {}
  } else {
    messages = parseEvents(text);
  }
  return { response, messages };
}

function emitError(id, code, message) {
  if (id === undefined) return;
  emit({ jsonrpc: '2.0', id, error: { code, message } });
}

async function establishSession() {
  if (!protocolVersion) protocolVersion = '2025-06-18';
  const initialized = await post({
    jsonrpc: '2.0',
    id: 'notebooklm-internal-initialize',
    method: 'initialize',
    params: { protocolVersion, capabilities: {} },
  }, { includeSession: false });
  const envelope = initialized.messages.find(message =>
    message?.jsonrpc === '2.0' &&
    message.id === 'notebooklm-internal-initialize' &&
    message.result?.protocolVersion === protocolVersion);
  if (initialized.response.status !== 200 ||
      !initialized.response.headers.get('mcp-session-id') || !envelope) {
    sessionId = null;
    throw Error('NOTEBOOKLM_SESSION_REINITIALIZATION_FAILED');
  }
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

async function send(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message) ||
      message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    process.stderr.write('Ignoring invalid MCP stdio message.\n');
    return;
  }
  if (message.method === 'initialize') {
    protocolVersion = message.params?.protocolVersion;
    sessionId = null;
  } else if (!sessionId && message.method !== 'notifications/initialized') {
    await establishSession();
  }

  let result = await post(message);
  if ([401, 404, 410].includes(result.response.status) && sessionId &&
      message.method !== 'initialize') {
    // A relay session can expire before its still-valid capability. Recreate
    // the MCP session once, then retry the original request exactly once.
    sessionId = null;
    await establishSession();
    result = await post(message);
  }

  if (result.response.status === 202 || message.id === undefined) return;
  if (result.response.status === 401) {
    sessionId = null;
    emitError(message.id, -32001,
      'NotebookLM session capability is invalid or expired');
    return;
  }

  const correlated = result.messages.filter(value =>
    value && typeof value === 'object' && value.jsonrpc === '2.0' &&
    Object.hasOwn(value, 'id') && value.id === message.id);
  if (!result.response.ok && correlated.length === 0) {
    emitError(message.id, -32002,
      'NotebookLM relay request failed (' + result.response.status + ')');
    return;
  }
  if (correlated.length === 0) {
    emitError(message.id, -32003,
      'NotebookLM relay returned no correlated JSON-RPC response');
    return;
  }
  for (const value of correlated) emit(value);
}

let chain = Promise.resolve();
const cancellations = new Set();
input.on('line', line => {
  if (closed || !line.trim()) return;
  let message;
  try { message = JSON.parse(line); }
  catch { process.stderr.write('Ignoring invalid MCP stdio JSON.\n'); return; }
  if (message?.jsonrpc === '2.0' && message.method === 'notifications/cancelled' &&
      message.id === undefined && sessionId) {
    // Cancellation must not wait for the tool call it is cancelling.
    const pending = post(message).catch(() => {});
    cancellations.add(pending);
    void pending.finally(() => cancellations.delete(pending));
    return;
  }
  chain = chain.then(async () => {
    try { await send(message); }
    catch { emitError(message?.id, -32004, 'NotebookLM relay is unavailable'); }
  });
});

input.on('close', () => {
  closed = true;
  void chain.finally(async () => {
    await Promise.allSettled([...cancellations]);
    if (sessionId) {
      await relayRequest({
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer ' + token,
          'Mcp-Session-Id': sessionId,
        },
        timeout: 5_000,
      }).catch(() => {});
    }
    process.exit(0);
  });
});
