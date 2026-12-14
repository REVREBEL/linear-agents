import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createJobStore } from '../jobs/persistence/job-store.mjs';
import {
  createNotebookLmCapabilityAuthority,
  createNotebookLmCapabilityAuthenticator,
} from '../bridge/server/mcp-relay/notebooklm-capability.mjs';
import { createNotebookLmCapabilityStore } from '../bridge/server/mcp-relay/notebooklm-capability-store.mjs';
import { createNotebookLmMcpRoute } from '../bridge/server/mcp-relay/notebooklm-route.mjs';
import { createNotebookLmMcpProxy } from '../bridge/server/mcp-relay/notebooklm-proxy.mjs';

const sessionA = '11111111-1111-4111-8111-111111111111';
const sessionB = '33333333-3333-4333-8333-333333333333';
const tenantA = '22222222-2222-4222-8222-222222222222';
const tenantB = '44444444-4444-4444-8444-444444444444';
const issueA = '55555555-5555-4555-8555-555555555555';
const tools = [
  'notebook_list', 'notebook_describe', 'source_list', 'source_read',
  'source_search', 'chat_ask', 'chat_start', 'chat_status', 'chat_cancel',
];
const registry = { agents: ['antigravity', 'chatgpt-cli', 'gemini', 'trae'].map(id => ({
  id,
  worker: { deployedName: 'linear-' + id + '-agent' },
  executionPolicy: { security: {
    mcpToolAllowlist: id === 'trae' ? [] : tools.map(name => 'notebooklm/' + name),
  } },
})) };

async function fixture(t, { now = () => Date.now(), enabled = true, ttlMs = 60_000 } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notebooklm-capability-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const jobStore = createJobStore(root);
  const capabilityStore = createNotebookLmCapabilityStore({
    root: path.join(root, 'capabilities'),
  });
  jobStore.setNotebookLmCapabilityRevoker((id, options) =>
    capabilityStore.revoke(id, options));
  const authority = createNotebookLmCapabilityAuthority({
    jobStore, capabilityStore, registry, enabled, now, ttlMs,
  });
  async function addJob({
    key = 'gemini:delivery-a', agent = 'gemini',
    agentSessionId = sessionA, organizationId = tenantA,
    issueId = issueA, state = 'running',
  } = {}) {
    await jobStore.claim(key, { agent, deliveryId: key.split(':')[1] });
    await jobStore.transition(key, state, {
      agentSessionId, organizationId, issueId,
    });
    return key;
  }
  return { jobStore, capabilityStore, authority, addJob };
}

test('capability is bound to one active job, authenticated agent session, tenant and registry worker', async t => {
  const f = await fixture(t);
  const key = await f.addJob();
  const issued = await f.authority.issue({ jobKey: key });
  assert.match(issued.token, /^nbm1\.[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/);
  const record = await f.jobStore.get(key);
  assert.equal(record.notebooklmCapabilityId, issued.capabilityId);
  assert.equal(record.notebooklmCapabilityHash.length, 64);
  assert.equal(JSON.stringify(record).includes(issued.token), false);
  const capabilityRecord = await f.capabilityStore.get(issued.capabilityId);
  assert.equal(capabilityRecord.tokenHash, record.notebooklmCapabilityHash);
  assert.equal(capabilityRecord.jobKey, key);
  assert.equal(JSON.stringify(capabilityRecord).includes(issued.token), false);
  const relayAuthenticator = createNotebookLmCapabilityAuthenticator({
    capabilityStore: createNotebookLmCapabilityStore({
      root: f.capabilityStore.root, readOnly: true,
    }),
    registry,
  });
  assert.equal(record.agentSessionId, sessionA);
  assert.equal(record.organizationId, tenantA);

  const principal = await relayAuthenticator.authenticate(issued.token);
  assert.equal(principal.agentId, 'gemini');
  assert.equal(principal.workerName, 'linear-gemini-agent');
  assert.equal(principal.agentSessionId, sessionA);
  assert.equal(principal.tenantId, tenantA);
  assert.equal(principal.jobKey, key);
  assert.equal(principal.capabilityId, issued.capabilityId);
  assert.deepEqual(principal.allowedTools, tools);
  assert.equal(await f.authority.authenticate(issued.token + 'x'), null);
  assert.equal(await f.authority.authenticate('not-a-capability'), null);
});

test('a capability cannot be rebound to a different session, tenant, issue, agent or worker', async t => {
  const f = await fixture(t);
  const key = await f.addJob();
  const issued = await f.authority.issue({ jobKey: key });
  await assert.rejects(
    () => f.jobStore.update(key, () => ({ agentSessionId: sessionB })),
    /NOTEBOOKLM_CAPABILITY_IDENTITY_IMMUTABLE/,
  );
  await assert.rejects(
    () => f.jobStore.transition(key, 'running', { organizationId: tenantB }),
    /NOTEBOOKLM_CAPABILITY_IDENTITY_IMMUTABLE/,
  );
  assert.ok(await f.authority.authenticate(issued.token));

  const tenantRebound = await f.addJob({ key: 'gemini:tenant-rebound' });
  const tenantCapability = await f.authority.issue({ jobKey: tenantRebound });
  await assert.rejects(
    () => f.jobStore.update(tenantRebound, () => ({ organizationId: tenantB })),
    /NOTEBOOKLM_CAPABILITY_IDENTITY_IMMUTABLE/,
  );

  const issueRebound = await f.addJob({ key: 'gemini:issue-rebound' });
  const issueCapability = await f.authority.issue({ jobKey: issueRebound });
  await assert.rejects(
    () => f.jobStore.update(issueRebound, () => ({
      issueId: '66666666-6666-4666-8666-666666666666',
    })),
    /NOTEBOOKLM_CAPABILITY_IDENTITY_IMMUTABLE/,
  );

  const other = await f.addJob({
    key: 'antigravity:delivery-b', agent: 'antigravity',
    agentSessionId: sessionB, organizationId: tenantB,
  });
  const otherCapability = await f.authority.issue({ jobKey: other });
  assert.notEqual(issued.capabilityId, otherCapability.capabilityId);
  const principal = await f.authority.authenticate(otherCapability.token);
  assert.equal(principal.agentId, 'antigravity');
  assert.equal(principal.agentSessionId, sessionB);
  assert.equal(principal.tenantId, tenantB);
  assert.equal(principal.workerName, 'linear-antigravity-agent');
});

test('relay rejects a capability whose Bridge job-state authority is terminal', async t => {
  const f = await fixture(t);
  const key = await f.addJob();
  const issued = await f.authority.issue({ jobKey: key });
  const record = await f.capabilityStore.get(issued.capabilityId);
  assert.equal(record.jobState, 'running');
  assert.ok(Number.isSafeInteger(record.authorityIssuedAt));
  await f.capabilityStore.put({ ...record, jobState: 'completed' });
  assert.equal(await f.authority.authenticate(issued.token), null);
});

test('startup reconciliation re-revokes terminal capabilities even when the ledger already says revoked', async t => {
  const f = await fixture(t);
  const key = await f.addJob();
  const issued = await f.authority.issue({ jobKey: key });
  await f.jobStore.transition(key, 'completed', { exitCode: 0 });
  const ledger = await f.jobStore.get(key);
  assert.ok(ledger.notebooklmCapabilityRevokedAt);
  const activeAgain = await f.capabilityStore.get(issued.capabilityId);
  await f.capabilityStore.put({ ...activeAgain, revokedAt: null, jobState: 'running' });
  assert.ok(await f.authority.authenticate(issued.token));
  assert.equal(await f.jobStore.reconcile(), 0);
  assert.equal(await f.authority.authenticate(issued.token), null);
  assert.ok((await f.capabilityStore.get(issued.capabilityId)).revokedAt);
});

test('terminal job transitions automatically revoke the capability', async t => {
  const f = await fixture(t);
  const key = await f.addJob();
  const issued = await f.authority.issue({ jobKey: key });
  assert.ok(await f.authority.authenticate(issued.token));
  await f.jobStore.transition(key, 'completed', { exitCode: 0 });
  const record = await f.jobStore.get(key);
  assert.ok(record.notebooklmCapabilityRevokedAt);
  assert.ok((await f.capabilityStore.get(issued.capabilityId)).revokedAt);
  assert.equal(await f.authority.authenticate(issued.token), null);
});

test('explicit revocation and process restart reconciliation invalidate active capabilities', async t => {
  const f = await fixture(t);
  const first = await f.addJob({ key: 'gemini:revoke' });
  const tokenA = await f.authority.issue({ jobKey: first });
  assert.equal(await f.authority.revoke({ jobKey: first, reason: 'operator_revoke' }), true);
  assert.equal(await f.authority.authenticate(tokenA.token), null);
  assert.ok((await f.capabilityStore.get(tokenA.capabilityId)).revokedAt);

  const second = await f.addJob({ key: 'gemini:restart' });
  const tokenB = await f.authority.issue({ jobKey: second });
  assert.equal(await f.authority.authenticate(tokenB.token) !== null, true);
  assert.equal(await f.jobStore.reconcile(), 2);
  assert.ok((await f.capabilityStore.get(tokenB.capabilityId)).revokedAt);
  assert.equal(await f.authority.authenticate(tokenB.token), null);
});

test('expired, disabled, unsupported and duplicate capabilities are denied', async t => {
  let clock = 10_000;
  const f = await fixture(t, { now: () => clock, ttlMs: 60_000 });
  const key = await f.addJob();
  const issued = await f.authority.issue({ jobKey: key });
  await assert.rejects(() => f.authority.issue({ jobKey: key }), /ALREADY_ACTIVE/);
  clock += 60_001;
  assert.equal(await f.authority.authenticate(issued.token), null);

  const disabled = await fixture(t, { enabled: false });
  const disabledKey = await disabled.addJob();
  await assert.rejects(() => disabled.authority.issue({ jobKey: disabledKey }), /ISSUANCE_DISABLED/);

  const unsupported = await f.addJob({
    key: 'trae:delivery-c', agent: 'trae', agentSessionId: sessionB,
  });
  await assert.rejects(() => f.authority.issue({ jobKey: unsupported }), /NOT_AUTHORIZED/);
});

test('ledger metadata updates cannot alter job identity or lifecycle state', async t => {
  const f = await fixture(t);
  const key = await f.addJob();
  await assert.rejects(() => f.jobStore.update(key, () => ({ state: 'completed' })),
    /INVALID_JOB_LEDGER_PATCH/);
  await assert.rejects(() => f.jobStore.update(key, () => ({ key: 'other' })),
    /INVALID_JOB_LEDGER_PATCH/);
  assert.equal((await f.jobStore.get(key)).state, 'running');
});

test('route authenticates only the session capability and passes the ledger-derived principal', async t => {
  const f = await fixture(t);
  const key = await f.addJob();
  const issued = await f.authority.issue({ jobKey: key });
  let forwarded = null;
  const proxy = {
    async handle(request, response, principal) {
      forwarded = principal;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ agent: principal.agentId, session: principal.agentSessionId }));
    },
  };
  const route = createNotebookLmMcpRoute({
    capabilityAuthority: f.authority, proxy,
  });
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://' + request.headers.host);
    if (!await route(request, response, { url })) {
      response.writeHead(404); response.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const missing = await fetch(endpoint + '/mcp/notebooklm', { method: 'POST' });
  assert.equal(missing.status, 401);
  const invalid = await fetch(endpoint + '/mcp/notebooklm', {
    method: 'POST', headers: { Authorization: 'Bearer invalid' },
  });
  assert.equal(invalid.status, 401);
  const valid = await fetch(endpoint + '/mcp/notebooklm', {
    method: 'POST', headers: { Authorization: 'Bearer ' + issued.token },
  });
  assert.equal(valid.status, 200);
  assert.deepEqual(await valid.json(), { agent: 'gemini', session: sessionA });
  assert.equal(forwarded.jobKey, key);
  assert.equal(forwarded.tenantId, tenantA);

  await f.jobStore.transition(key, 'failed');
  const revoked = await fetch(endpoint + '/mcp/notebooklm', {
    method: 'POST', headers: { Authorization: 'Bearer ' + issued.token },
  });
  assert.equal(revoked.status, 401);
  const jobsPath = await fetch(endpoint + '/jobs', { method: 'POST' });
  assert.equal(jobsPath.status, 404);
});

test('authenticated agent capability completes NotebookLM initialize, discovery and Q&A end to end', async t => {
  const f = await fixture(t);
  const key = await f.addJob({ key: 'chatgpt-cli:live', agent: 'chatgpt-cli' });
  const issued = await f.authority.issue({ jobKey: key });
  const upstream = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const send = value => {
      response.writeHead(200, {
        'Content-Type': 'text/event-stream',
        ...(body.method === 'initialize' ? {
          'Mcp-Session-Id': 'upstream-session-for-agent',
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
        ...tools.map(name => ({ name, inputSchema: { type: 'object' } })),
        { name: 'notebook_delete', inputSchema: { type: 'object' } },
      ] } });
    } else if (body.method === 'tools/call') {
      send({ jsonrpc: '2.0', id: body.id, result: {
        content: [{ type: 'text', text: 'Grounded answer from the selected notebook.' }],
        structuredContent: {
          answer: 'Grounded answer from the selected notebook.',
          conversation_id: 'follow-up-conversation-id',
          citations: [{ source_id: 'source-a', title: 'Source A', citation: 'Page 4' }],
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
    loadScope: async tenant => tenant === tenantA ? new Map([['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', new Set(['follow-up-conversation-id'])]]) : new Map(),
  });
  const route = createNotebookLmMcpRoute({
    capabilityAuthority: f.authority, proxy,
  });
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://' + request.headers.host);
    if (!await route(request, response, { url })) {
      response.writeHead(404); response.end();
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/mcp/notebooklm';
  const headers = {
    Authorization: 'Bearer ' + issued.token,
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
  };
  const rpc = (id, method, params = {}, sessionId = null) => fetch(endpoint, {
    method: 'POST',
    headers: { ...headers, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const init = await rpc(1, 'initialize', {
    protocolVersion: '2025-06-18', capabilities: {},
  });
  assert.equal(init.status, 200);
  const sessionId = init.headers.get('mcp-session-id');
  assert.equal(sessionId, 'upstream-session-for-agent');
  const initText = await init.text();
  assert.match(initText, /notebooklm-py/);

  const listed = await rpc(2, 'tools/list', {}, sessionId);
  assert.equal(listed.status, 200);
  const listedPayload = JSON.parse((await listed.text()).split('\n')
    .find(line => line.startsWith('data:')).slice(5).trim());
  assert.deepEqual(listedPayload.result.tools.map(tool => tool.name), tools);

  const denied = await rpc(3, 'tools/call', {
    name: 'notebook_delete',
    arguments: { notebook_id: 'notebook-helpdesk' },
  }, sessionId);
  assert.equal(denied.status, 403);

  const answer = await rpc(4, 'tools/call', {
    name: 'chat_ask',
    arguments: { notebook: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversation_id: 'follow-up-conversation-id', question: 'Summarize the project.' },
  }, sessionId);
  assert.equal(answer.status, 200);
  const answerPayload = JSON.parse((await answer.text()).split('\n')
    .find(line => line.startsWith('data:')).slice(5).trim()).result;
  assert.equal(answerPayload.structuredContent.answer,
    'Grounded answer from the selected notebook.');
  assert.equal(answerPayload.structuredContent.conversation_id,
    'follow-up-conversation-id');
  assert.deepEqual(answerPayload.structuredContent.citations,
    [{ source_id: 'source-a', title: 'Source A', citation: 'Page 4' }]);

  await f.jobStore.transition(key, 'completed');
  const afterEnd = await rpc(5, 'tools/call', {
    name: 'chat_ask', arguments: { notebook: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', conversation_id: 'follow-up-conversation-id', question: 'Follow up.' },
  }, sessionId);
  assert.equal(afterEnd.status, 401);
});

test('expired or revoked capability rotates without rebinding job identity', async t => {
  let clock = Date.now();
  const f = await fixture(t, {now: () => clock});
  const key = await f.addJob();
  const first = await f.authority.issue({jobKey:key});
  clock += 60001;
  const second = await f.authority.issue({jobKey:key});
  assert.notEqual(second.capabilityId, first.capabilityId);
  assert.ok((await f.capabilityStore.get(first.capabilityId)).revokedAt);
  assert.equal(await f.authority.authenticate(first.token),null);
  assert.equal((await f.authority.authenticate(second.token)).tenantId,tenantA);
  await f.authority.revoke({jobKey:key});
  const third = await f.authority.issue({jobKey:key});
  assert.equal(await f.authority.authenticate(second.token),null);
  assert.equal((await f.authority.authenticate(third.token)).agentSessionId,sessionA);
  await f.jobStore.transition(key,'completed');
  assert.equal(await f.authority.authenticate(third.token),null);
  await assert.rejects(()=>f.authority.issue({jobKey:key}),/NOT_AUTHORIZED/);
});

test('concurrent replacement permits exactly one new capability', async t => {
  let clock=Date.now();
  const f=await fixture(t,{now:()=>clock});
  const key=await f.addJob();
  const first=await f.authority.issue({jobKey:key});
  clock+=60001;
  const results=await Promise.allSettled([f.authority.issue({jobKey:key}),f.authority.issue({jobKey:key})]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  assert.match(results.find(x=>x.status==='rejected').reason.message,/ALREADY_ACTIVE/);
  assert.ok((await f.capabilityStore.get(first.capabilityId)).revokedAt);
});

test('rotation denies new issuance when old capability revocation fails', async t => {
  let clock=Date.now();
  const f=await fixture(t,{now:()=>clock});
  const key=await f.addJob();
  const first=await f.authority.issue({jobKey:key});
  clock+=60001;
  f.jobStore.setNotebookLmCapabilityRevoker(async()=>{throw Error('authority unavailable');});
  await assert.rejects(()=>f.authority.issue({jobKey:key}),/authority unavailable/);
  assert.equal((await f.jobStore.get(key)).notebooklmCapabilityId,first.capabilityId);
  assert.equal((await fs.readdir(f.capabilityStore.root)).filter(x=>x.endsWith('.json')).length,1);
});

test('active lifecycle renews the same token and stops at completion', async t => {
  let clock = Date.now();
  const f = await fixture(t, {now:()=>clock});
  const key = await f.addJob();
  const issued = await f.authority.issue({jobKey:key});
  clock += 31000;
  assert.equal(await f.authority.renewActive(),1);
  const row = await f.jobStore.get(key);
  assert.equal(row.notebooklmCapabilityId,issued.capabilityId);
  assert.equal(row.notebooklmCapabilityExpiresAt,clock+60000);
  clock += 30000;
  assert.ok(await f.authority.authenticate(issued.token));
  await f.jobStore.transition(key,'completed');
  assert.equal(await f.authority.renewActive(),0);
  assert.equal(await f.authority.authenticate(issued.token),null);
});

test('renewal cannot revive expired tokens or exceed the absolute lifetime',async t=>{
  let clock=Date.now();
  const f=await fixture(t,{now:()=>clock,ttlMs:4*60*60_000});
  const key=await f.addJob();
  const issued=await f.authority.issue({jobKey:key});
  const hardEnd=clock+12*60*60_000;
  for(let i=0;i<5;i++){clock+=2*60*60_000;await f.authority.renewActive();}
  assert.equal((await f.jobStore.get(key)).notebooklmCapabilityExpiresAt,hardEnd);
  clock=hardEnd;
  assert.equal(await f.authority.renewActive(),0);
  assert.equal(await f.authority.authenticate(issued.token),null);
});

test('renewal and terminal transition serialize without resurrecting a revoked token',async t=>{
  let clock=Date.now();
  const f=await fixture(t,{now:()=>clock});
  const key=await f.addJob();
  const issued=await f.authority.issue({jobKey:key});
  clock+=31000;
  await Promise.all([f.authority.renewActive(),f.jobStore.transition(key,'completed')]);
  assert.equal((await f.jobStore.get(key)).state,'completed');
  assert.ok((await f.capabilityStore.get(issued.capabilityId)).revokedAt);
  assert.equal(await f.authority.authenticate(issued.token),null);
});
