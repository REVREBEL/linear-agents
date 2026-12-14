import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline';
import { createNotebookLmCapabilityStore } from '../bridge/server/mcp-relay/notebooklm-capability-store.mjs';
import { createNotebookLmCapabilityAuthenticator } from '../bridge/server/mcp-relay/notebooklm-capability.mjs';
import { createNotebookLmMcpProxy } from '../bridge/server/mcp-relay/notebooklm-proxy.mjs';
import { createNotebookLmMcpRoute } from '../bridge/server/mcp-relay/notebooklm-route.mjs';

const notebook = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const conversation = 'conversation-relay-test';
const agentSessionId = '11111111-1111-4111-8111-111111111111';
const organizationId = '22222222-2222-4222-8222-222222222222';
const issueId = '33333333-3333-4333-8333-333333333333';
const allowedTools = [
  'notebook_list', 'notebook_describe', 'source_list', 'source_read',
  'source_search', 'chat_ask', 'chat_start', 'chat_status', 'chat_cancel',
];
const registry = { agents: [{
  id: 'gemini',
  worker: { deployedName: 'linear-gemini-agent' },
  executionPolicy: { security: {
    mcpToolAllowlist: allowedTools.map(name => 'notebooklm/' + name),
  } },
}] };

test('capability store is a narrow, read-only relay boundary', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notebooklm-store-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writer = createNotebookLmCapabilityStore({ root });
  const id = randomUUID();
  const record = {
    capabilityId: id, tokenHash: 'a'.repeat(64),
    jobKey: 'gemini:delivery', agent: 'gemini',
    workerName: 'linear-gemini-agent', agentSessionId,
    organizationId, issueId, issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000, revokedAt: null,
  };
  await writer.put(record);
  const stat = await fs.stat(path.join(root, id + '.json'));
  assert.equal(stat.mode & 0o777, 0o640);

  const reader = createNotebookLmCapabilityStore({ root, readOnly: true });
  assert.deepEqual(await reader.get(id), record);
  await assert.rejects(() => reader.put({ ...record }), /READ_ONLY/);
  await assert.rejects(() => reader.revoke(id), /READ_ONLY/);
  assert.equal(await writer.revoke(id, { reason: 'test_revoke' }), true);
  assert.ok((await reader.get(id)).revokedAt);
});

test('stdio MCP client initializes, discovers tools, asks NotebookLM and closes its session', async t => {
  if (process.getuid() !== 0) return t.skip('protected Unix socket fixture requires root');
  const passwd = await fs.readFile('/etc/passwd', 'utf8');
  const relay = passwd.split('\n').find(line => line.startsWith('notebooklm-relay:'));
  if (!relay) return t.skip('dedicated relay identity unavailable');
  const root = await fs.mkdtemp('/run/notebooklm-relay-test-');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const capabilityStore = createNotebookLmCapabilityStore({
    root: path.join(root, 'capabilities'),
  });
  const capabilityId = randomUUID();
  const token = 'nbm1.' + capabilityId + '.' +
    randomBytes(32).toString('base64url');
  await capabilityStore.put({
    capabilityId,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    jobKey: 'gemini:relay-test', agent: 'gemini',
    workerName: 'linear-gemini-agent', agentSessionId,
    organizationId, issueId, jobState: 'running', issuedAt: Date.now(),
    authorityIssuedAt: Date.now(), expiresAt: Date.now() + 60 * 60_000, revokedAt: null,
  });
  const authenticator = createNotebookLmCapabilityAuthenticator({
    capabilityStore: createNotebookLmCapabilityStore({
      root: capabilityStore.root, readOnly: true,
    }),
    registry,
  });

  let upstreamSessionDeleted = false;
  const upstream = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (request.method === 'DELETE') {
      upstreamSessionDeleted = request.headers['mcp-session-id'] === 'relay-session';
      response.writeHead(200); response.end(); return;
    }
    const send = value => {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        ...(body.method === 'initialize' ? {
          'Mcp-Session-Id': 'relay-session',
          'Mcp-Protocol-Version': body.params.protocolVersion,
        } : {}),
      });
      response.end('event: message\ndata: ' + JSON.stringify(value) + '\n\n');
    };
    if (body.method === 'initialize') {
      send({ jsonrpc: '2.0', id: body.id, result: {
        protocolVersion: body.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'notebooklm-py', version: 'test' },
      } });
    } else if (body.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: body.id, result: { tools: [
        ...allowedTools.map(name => ({ name, inputSchema: { type: 'object' } })),
        { name: 'notebook_delete', inputSchema: { type: 'object' } },
      ] } });
    } else if (body.method === 'tools/call') {
      send({ jsonrpc: '2.0', id: body.id, result: {
        content: [{ type: 'text', text: 'Answer returned by NotebookLM.' }],
        structuredContent: {
          answer: 'Answer returned by NotebookLM.',
          conversation_id: 'conversation-relay-test',
          citations: [{ source_id: 's1', title: 'Project Notes', citation: 'Page 2' }],
        },
      } });
    } else {
      response.writeHead(202); response.end();
    }
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const proxy = createNotebookLmMcpProxy({
    upstreamUrl: 'http://127.0.0.1:' + upstream.address().port + '/mcp',
    loadScope: async () => new Map([[notebook, new Set([conversation])]]),
  });
  const route = createNotebookLmMcpRoute({
    capabilityAuthority: authenticator, proxy,
  });
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (!await route(request, response, { url })) {
      response.writeHead(404); response.end();
    }
  });
  const socketPath = path.join(root, 'mcp.sock');
  await new Promise(resolve => server.listen(socketPath, resolve));
  await fs.chown(socketPath, Number(relay.split(':')[2]), Number(relay.split(':')[3]));
  await fs.chmod(socketPath, 0o660);
  t.after(() => new Promise(resolve => server.close(resolve)));

  const child = spawn(process.execPath, [
    path.resolve('bridge/server/mcp-relay/notebooklm-stdio-client.mjs'),
  ], {
    env: {
      ...process.env,
      NOTEBOOKLM_MCP_SOCKET: socketPath,
      NOTEBOOKLM_MCP_TOKEN: token,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  async function nextResponse() {
    const next = await Promise.race([
      iterator.next(),
      new Promise((_, reject) => setTimeout(() => reject(Error('MCP stdio response timeout')), 3_000)),
    ]);
    assert.equal(next.done, false);
    return JSON.parse(next.value);
  }
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {},
  } });
  const initialized = await nextResponse();
  assert.equal(initialized.result.serverInfo.name, 'notebooklm-py');
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listed = await nextResponse();
  assert.deepEqual(listed.result.tools.map(tool => tool.name), allowedTools);

  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {
    name: 'chat_ask',
    arguments: { notebook, conversation_id: conversation, question: 'Summarize the project.' },
  } });
  const answer = await nextResponse();
  assert.equal(answer.result.structuredContent.answer, 'Answer returned by NotebookLM.');
  assert.equal(answer.result.structuredContent.conversation_id, 'conversation-relay-test');
  assert.deepEqual(answer.result.structuredContent.citations, [
    { source_id: 's1', title: 'Project Notes', citation: 'Page 2' },
  ]);

  child.stdin.end();
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  assert.equal(exitCode, 0);
  assert.equal(upstreamSessionDeleted, true);
});

test('stdio client refuses attacker-owned socket and untrusted directory before sending bearer', async t => {
  if (process.getuid() !== 0) return t.skip('protected socket fixture requires root');
  const root = await fs.mkdtemp('/run/notebooklm-socket-denial-');
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const untrusted = path.join(root, 'untrusted');
  await fs.mkdir(untrusted, {mode:0o777}); await fs.chmod(untrusted, 0o777);
  for (const dir of [root, untrusted]) {
    const socketPath = path.join(dir, 'fake.sock');
    let requests = 0;
    const fake = http.createServer((req,res) => { requests++; res.end('fake'); });
    await new Promise(resolve => fake.listen(socketPath, resolve));
    const child = spawn(process.execPath, [path.resolve('bridge/server/mcp-relay/notebooklm-stdio-client.mjs')],
      {env:{...process.env, NOTEBOOKLM_MCP_SOCKET:socketPath, NOTEBOOKLM_MCP_TOKEN:'fixture-not-a-secret'},
       stdio:['pipe','pipe','pipe']});
    let stdout = '';
    child.stdout.on('data', chunk => stdout += chunk);
    child.stdin.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',
      params:{protocolVersion:'2025-06-18',capabilities:{}}})+'\n');
    await new Promise(resolve => child.once('close',resolve));
    assert.equal(JSON.parse(stdout).error.code,-32004);
    assert.equal(requests,0);
    await new Promise(resolve => fake.close(resolve));
  }
});
