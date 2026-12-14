import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createNotebookLmMcpProxy } from '../bridge/server/mcp-relay/notebooklm-proxy.mjs';

const notebook = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const conversation = 'conversation-abc';
const allowed = [
  'notebook_list', 'notebook_describe', 'source_list', 'source_read',
  'source_search', 'chat_ask', 'chat_start', 'chat_status', 'chat_cancel',
];
const event = payload => 'event: message\ndata: ' + JSON.stringify(payload) + '\n\n';
const parseEvent = text => {
  const line = text.split(/\r?\n/).find(value => value.startsWith('data:'));
  return line ? JSON.parse(line.slice(5).trim()) : null;
};
const principal = overrides => ({
  identityKey: 'capability-id-one',
  capabilityId: 'capability-id-one',
  jobKey: 'gemini:delivery-one',
  agentSessionId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  agentId: 'gemini',
  workerName: 'linear-gemini-agent',
  allowedTools: allowed,
  expiresAt: Date.now() + 60 * 60_000,
  ...overrides,
});
async function fixture(t, { now = () => Date.now() } = {}) {
  const calls = [];
  const upstream = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    calls.push({ body, headers: request.headers });
    if (body.method === 'notifications/initialized') {
      response.writeHead(202); return response.end();
    }
    if (body.method === 'initialize') {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Mcp-Session-Id': 'notebooklm-session-12345678',
        'Mcp-Protocol-Version': body.params.protocolVersion,
      });
      return response.end(event({ jsonrpc: '2.0', id: body.id, result: {
        protocolVersion: body.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'notebooklm-py', version: 'fixture' },
      } }));
    }
    if (body.method === 'tools/list') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return response.end(event({ jsonrpc: '2.0', id: body.id, result: { tools: [
        ...allowed.map(name => ({ name, inputSchema: { type: 'object' } })),
        { name: 'notebook_delete', inputSchema: { type: 'object' } },
      ] } }));
    }
    if (body.method === 'tools/call') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return response.end(event({ jsonrpc: '2.0', id: body.id, result: {
        content: [{ type: 'text', text: 'Grounded NotebookLM answer [1].' }],
        structuredContent: {
          answer: 'Grounded NotebookLM answer [1].',
          conversation_id: 'conversation-abc',
          citations: [{ source_id: 'source-1', title: 'Architecture notes' }],
        },
      } }));
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.end(event({ jsonrpc: '2.0', id: body.id, result: {} }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const proxy = createNotebookLmMcpProxy({
    upstreamUrl: 'http://127.0.0.1:' + upstream.address().port + '/mcp', now,
    loadScope: async tenant => tenant === principal().tenantId ? new Map([[notebook, new Set([conversation])]]) : new Map(),
  });
  const server = http.createServer(async (request, response) => {
    const sessionPrincipal = request.headers['x-test-principal'] === 'other'
      ? principal({ identityKey: 'identity-hash-two', agentId: 'antigravity',
          workerName: 'linear-antigravity-agent' })
      : principal();
    await proxy.handle(request, response, sessionPrincipal);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {
    calls,
    endpoint: 'http://127.0.0.1:' + server.address().port + '/mcp',
  };
}
function send(endpoint, method, { id, rpcMethod, params = {}, sessionId, other = false } = {}) {
  const target = new URL(endpoint);
  return new Promise((resolve, reject) => {
    const headers = {
      Host: '127.0.0.1',
      Accept: 'application/json, text/event-stream',
      ...(rpcMethod ? { 'Content-Type': 'application/json' } : {}),
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      ...(other ? { 'X-Test-Principal': 'other' } : {}),
    };
    const request = http.request({
      hostname: target.hostname, port: Number(target.port),
      path: target.pathname, method, headers,
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        headers: new Headers(response.headers),
        text: async () => Buffer.concat(chunks).toString(),
      }));
    });
    request.on('error', reject);
    if (rpcMethod) request.end(JSON.stringify({
      jsonrpc: '2.0', ...(id === undefined ? {} : { id }),
      method: rpcMethod, params,
    }));
    else request.end();
  });
}

test('proxy filters discovery and preserves NotebookLM answer, citations and conversation IDs', async t => {
  const f = await fixture(t);
  const init = await send(f.endpoint, 'POST', {
    id: 1, rpcMethod: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {} },
  });
  assert.equal(init.status, 200);
  const sessionId = init.headers.get('mcp-session-id');
  assert.equal(sessionId, 'notebooklm-session-12345678');
  await send(f.endpoint, 'POST', { rpcMethod: 'notifications/initialized', sessionId });
  const listed = await send(f.endpoint, 'POST', {
    id: 2, rpcMethod: 'tools/list', sessionId,
  });
  assert.equal(listed.status, 200);
  assert.deepEqual(parseEvent(await listed.text()).result.tools.map(x => x.name), allowed);

  const denied = await send(f.endpoint, 'POST', {
    id: 3, rpcMethod: 'tools/call',
    params: { name: 'notebook_delete', arguments: {} }, sessionId,
  });
  assert.equal(denied.status, 403);
  assert.equal(f.calls.filter(call => call.body.method === 'tools/call').length, 0);

  const answer = await send(f.endpoint, 'POST', {
    id: 4, rpcMethod: 'tools/call',
    params: { name: 'chat_ask', arguments: { notebook, conversation_id: conversation, question: 'Summarize.' } },
    sessionId,
  });
  const result = parseEvent(await answer.text()).result;
  assert.equal(answer.status, 200);
  assert.equal(result.structuredContent.answer, 'Grounded NotebookLM answer [1].');
  assert.equal(result.structuredContent.conversation_id, 'conversation-abc');
  assert.deepEqual(result.structuredContent.citations,
    [{ source_id: 'source-1', title: 'Architecture notes' }]);
  assert.equal(f.calls.find(call => call.body.method === 'tools/call').headers.authorization, undefined);
});

test('proxy binds sessions to the authorized agent identity and expires stale sessions', async t => {
  let clock = 10_000;
  const f = await fixture(t, { now: () => clock });
  const init = await send(f.endpoint, 'POST', {
    id: 1, rpcMethod: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {} },
  });
  const sessionId = init.headers.get('mcp-session-id');
  const crossAgent = await send(f.endpoint, 'POST', {
    id: 2, rpcMethod: 'tools/list', sessionId, other: true,
  });
  assert.equal(crossAgent.status, 401);
  const stillValid = await send(f.endpoint, 'POST', {id: 9, rpcMethod: 'tools/list', sessionId});
  assert.equal(stillValid.status, 200);
  clock = Date.now() + 13 * 60 * 60_000;
  const expired = await send(f.endpoint, 'POST', {
    id: 3, rpcMethod: 'tools/list', sessionId,
  });
  assert.equal(expired.status, 401);
});

test('proxy DELETE revokes its session and rejects unsupported protocol versions', async t => {
  const f = await fixture(t);
  const unsupported = await send(f.endpoint, 'POST', {
    id: 1, rpcMethod: 'initialize',
    params: { protocolVersion: '2026-07-28', capabilities: {} },
  });
  assert.equal(unsupported.status, 400);
  const init = await send(f.endpoint, 'POST', {
    id: 2, rpcMethod: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {} },
  });
  const sessionId = init.headers.get('mcp-session-id');
  const deleted = await send(f.endpoint, 'DELETE', { sessionId });
  assert.equal(deleted.status, 200);
  const after = await send(f.endpoint, 'POST', {
    id: 3, rpcMethod: 'tools/list', sessionId,
  });
  assert.equal(after.status, 401);
});

test('proxy refuses non-loopback upstreams and non-MCP paths', () => {
  assert.throws(() => createNotebookLmMcpProxy({
    upstreamUrl: 'https://example.com/mcp',
  }), /NOTEBOOKLM_UPSTREAM_MUST_BE_LOOPBACK_MCP/);
  assert.throws(() => createNotebookLmMcpProxy({
    upstreamUrl: 'http://127.0.0.1:9420/other',
  }), /NOTEBOOKLM_UPSTREAM_MUST_BE_LOOPBACK_MCP/);
});

test('tenant discovery never contacts account-wide list; cross-notebook and unowned chat requests are denied', async t => {
  const f = await fixture(t);
  const init = await send(f.endpoint, 'POST', {id: 1, rpcMethod: 'initialize',
    params: {protocolVersion: '2025-06-18', capabilities: {}}});
  const sessionId = init.headers.get('mcp-session-id');
  const invoke = (name, args) => send(f.endpoint, 'POST', {id: 2, rpcMethod: 'tools/call',
    sessionId, params: {name, arguments: args}});
  const list = await invoke('notebook_list', {});
  assert.deepEqual(JSON.parse(await list.text()).result.structuredContent,
    {notebooks: [{id: notebook}], total: 1, offset: 0, has_more: false});
  for (const [name, args] of [
    ['source_list', {notebook: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'}],
    ['notebook_describe', {notebook: 'Agent Bridge'}],
    ['chat_ask', {notebook, question: 'read latest'}],
    ['chat_ask', {notebook, conversation_id: 'foreign'}],
    ['chat_status', {notebook, conversation_id: conversation, task_id: 'foreign-task'}],
    ['chat_cancel', {notebook}],
    ['chat_start', {notebook, conversation_id: conversation}],
  ]) assert.equal((await invoke(name, args)).status, 403, name);
  assert.equal(f.calls.filter(x => x.body.method === 'tools/call').length, 0);
  assert.equal((await invoke('source_list', {notebook})).status, 200);
  assert.equal((await invoke('chat_ask', {notebook, conversation_id: conversation, question: 'follow-up'})).status, 200);
});
