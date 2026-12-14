import readline from 'node:readline';

const endpoint = process.env.NOTEBOOKLM_MCP_URL ||
  'http://127.0.0.1:9430/mcp/notebooklm';
const token = process.env.NOTEBOOKLM_MCP_TOKEN || '';
const parsedEndpoint = new URL(endpoint);
if (parsedEndpoint.protocol !== 'http:' ||
    parsedEndpoint.hostname !== '127.0.0.1' ||
    parsedEndpoint.pathname !== '/mcp/notebooklm' ||
    parsedEndpoint.search || parsedEndpoint.hash || !token) {
  process.stderr.write('NotebookLM session capability is unavailable.\n');
  process.exit(1);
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

async function send(message) {
  const headers = {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (protocolVersion) headers['Mcp-Protocol-Version'] = protocolVersion;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(190_000),
    redirect: 'error',
  });
  const nextSession = response.headers.get('mcp-session-id');
  if (nextSession) sessionId = nextSession;
  if (response.status === 202 || message.id === undefined) return;
  const text = await response.text();
  let messages = [];
  if (response.headers.get('content-type')?.includes('application/json')) {
    try { messages = [JSON.parse(text)]; } catch {}
  } else {
    messages = parseEvents(text);
  }
  if (response.status === 401) {
    emit({
      jsonrpc: '2.0', id: message.id,
      error: { code: -32001, message: 'NotebookLM session capability is invalid or expired' },
    });
    return;
  }
  if (!response.ok && !messages.length) {
    emit({
      jsonrpc: '2.0', id: message.id,
      error: { code: -32002, message: 'NotebookLM relay request failed (' + response.status + ')' },
    });
    return;
  }
  for (const result of messages) emit(result);
  if (!messages.length) {
    emit({
      jsonrpc: '2.0', id: message.id,
      error: { code: -32003, message: 'NotebookLM relay returned no MCP response' },
    });
  }
}

let chain = Promise.resolve();
input.on('line', line => {
  if (closed || !line.trim()) return;
  chain = chain.then(async () => {
    let message;
    try { message = JSON.parse(line); }
    catch {
      process.stderr.write('Ignoring invalid MCP stdio message.\n');
      return;
    }
    if (message?.method === 'initialize' &&
        typeof message.params?.protocolVersion === 'string') {
      protocolVersion = message.params.protocolVersion;
    }
    try { await send(message); }
    catch {
      if (message.id !== undefined) {
        emit({
          jsonrpc: '2.0', id: message.id,
          error: { code: -32004, message: 'NotebookLM relay is unavailable' },
        });
      }
    }
  });
});
input.on('close', () => {
  closed = true;
  void chain.finally(async () => {
    if (sessionId) {
      await fetch(endpoint, {
        method: 'DELETE',
        headers: {
          Authorization: 'Bearer ' + token,
          'Mcp-Session-Id': sessionId,
        },
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      }).catch(() => {});
    }
    process.exit(0);
  });
});
