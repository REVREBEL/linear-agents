import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createNotebookLmCapabilityStore } from '../bridge/server/mcp-relay/notebooklm-capability-store.mjs';
import { createNotebookLmCapabilityAuthorityClient, createNotebookLmAuthoritySignatureForTest } from '../bridge/server/mcp-relay/notebooklm-capability-authority-client.mjs';
import { createNotebookLmCapabilityAuthorityServer } from '../bridge/server/mcp-relay/notebooklm-capability-authority-http.mjs';

const tools = ['notebook_list','notebook_describe','source_list','source_read','source_search','chat_ask','chat_start','chat_status','chat_cancel'];
const registry = { agents: [{
  id: 'gemini', worker: { deployedName: 'linear-gemini-agent' },
  executionPolicy: { security: { mcpToolAllowlist: tools.map(name => 'notebooklm/' + name) } },
}] };
const session = '11111111-1111-4111-8111-111111111111';
const tenant = '22222222-2222-4222-8222-222222222222';
const secret = 'authority-test-secret-'.padEnd(48, 'x');

async function socketRequest(socketPath, method, pathname, body, headers = {}) {
  return await new Promise((resolve, reject) => {
    const request = http.request({ socketPath, path: pathname, method, headers }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({
        status: response.statusCode,
        body: Buffer.concat(chunks).length ? JSON.parse(Buffer.concat(chunks)) : {},
      }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notebooklm-authority-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const socketPath = path.join(root, 'authority.sock');
  const store = createNotebookLmCapabilityStore({ root: path.join(root, 'records') });
  const { server } = createNotebookLmCapabilityAuthorityServer({ capabilityStore: store, registry, secret });
  await new Promise(resolve => server.listen(socketPath, resolve));
  await fs.chmod(socketPath, 0o600);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = createNotebookLmCapabilityAuthorityClient({ socketPath, secret });
  return { root, socketPath, store, client };
}

function validRecord(overrides = {}) {
  const issuedAt = Date.now();
  return {
    capabilityId: randomUUID(), tokenHash: 'a'.repeat(64),
    jobKey: 'gemini:issue-132', agent: 'gemini',
    workerName: 'linear-gemini-agent', agentSessionId: session,
    organizationId: tenant, issueId: 'ABR-132', jobState: 'running',
    issuedAt, authorityIssuedAt: issuedAt, expiresAt: issuedAt + 60_000,
    revokedAt: null, ...overrides,
  };
}

test('capability store rejects symlink and FIFO records without following or blocking on them', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notebooklm-store-special-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createNotebookLmCapabilityStore({ root });
  const symlinkId = randomUUID();
  const victim = path.join(root, 'victim.json');
  await fs.writeFile(victim, '{"victim":true}\n');
  await fs.symlink(victim, path.join(root, symlinkId + '.json'));
  await assert.rejects(() => store.get(symlinkId), { code: 'ELOOP' });
  const fifoId = randomUUID();
  const fifo = path.join(root, fifoId + '.json');
  const result = spawnSync('mkfifo', [fifo]);
  if (result.error || result.status !== 0) return t.skip('mkfifo is unavailable');
  await assert.rejects(() => store.get(fifoId), /RECORD_NOT_REGULAR_FILE/);
  assert.equal(await fs.readFile(victim, 'utf8'), '{"victim":true}\n');
});

test('Bridge authority IPC issues, reads and revokes only signed capability records', async t => {
  const f = await fixture(t);
  const record = validRecord();
  const stored = await f.client.put(record);
  assert.equal(stored.capabilityId, record.capabilityId);
  assert.deepEqual(stored.allowedTools, tools);
  assert.equal((await f.client.get(record.capabilityId)).jobState, 'running');
  assert.equal(await f.client.revoke(record.capabilityId, { reason: 'execution_ended' }), true);
  const revoked = await f.client.get(record.capabilityId);
  assert.equal(revoked.jobState, 'terminal');
  assert.ok(revoked.revokedAt);
  assert.equal(await f.client.revoke(record.capabilityId), false);
});

test('authority refuses invalid job state, worker identity and unsupported agent grants', async t => {
  const f = await fixture(t);
  await assert.rejects(() => f.client.put(validRecord({ jobState: 'completed' })), /RECORD_NOT_AUTHORIZED/);
  await assert.rejects(() => f.client.put(validRecord({ workerName: 'other-worker' })), /RECORD_NOT_AUTHORIZED/);
  await assert.rejects(() => f.client.put(validRecord({ agent: 'trae', jobKey: 'trae:issue' })), /RECORD_NOT_AUTHORIZED/);
});

test('authority rejects an unauthenticated client and replayed signed requests', async t => {
  const f = await fixture(t);
  const invalid = createNotebookLmCapabilityAuthorityClient({ socketPath: f.socketPath, secret: 'wrong-secret'.padEnd(48, 'x') });
  await assert.rejects(() => invalid.put(validRecord()), /AUTHENTICATION_FAILED/);
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const pathname = '/v1/capabilities/' + randomUUID();
  const signature = createNotebookLmAuthoritySignatureForTest(secret, timestamp, nonce, 'GET', pathname, '');
  const headers = {
    'x-notebooklm-authority-timestamp': timestamp,
    'x-notebooklm-authority-nonce': nonce,
    'x-notebooklm-authority-signature': signature,
  };
  const first = await socketRequest(f.socketPath, 'GET', pathname, '', headers);
  const replay = await socketRequest(f.socketPath, 'GET', pathname, '', headers);
  assert.equal(first.status, 404);
  assert.equal(replay.status, 401);
});

test('capability store is not writable by an unprivileged agent identity', async t => {
  if (process.getuid?.() !== 0) return t.skip('requires root to model the deployed owner/group boundary');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notebooklm-store-acl-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const storePath = path.join(root, 'capabilities');
  await fs.mkdir(storePath, { mode: 0o750 });
  await fs.chown(storePath, 0, 0);
  await fs.chmod(storePath, 0o750);
  const record = path.join(storePath, randomUUID() + '.json');
  await fs.writeFile(record, '{"owner":"authority"}\n', { mode: 0o640 });
  await fs.chown(record, 0, 0);
  await fs.chmod(record, 0o640);
  const code = `const fs=require('node:fs');for(const p of process.argv.slice(1)){try{fs.writeFileSync(p,'agent-write');process.exitCode=1}catch(e){if(e.code!=='EACCES'&&e.code!=='EPERM')throw e}}`;
  const result = spawnSync('setpriv', [
    '--reuid=65534', '--regid=65534', '--clear-groups',
    '--', process.execPath, '-e', code, path.join(storePath, 'new.json'), record,
  ], { encoding: 'utf8' });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await fs.readFile(record, 'utf8'), '{"owner":"authority"}\n');
  await assert.rejects(() => fs.access(path.join(storePath, 'new.json')));
});

test('authority revokes by job key and reconciles orphaned records without a ledger', async t => {
  const f = await fixture(t);
  const a = validRecord();
  const b = validRecord({ jobKey: 'gemini:other' });
  await f.client.put(a);
  await f.client.put(b);
  assert.equal(await f.client.revokeMatching(a.jobKey), 1);
  assert.ok((await f.client.get(a.capabilityId)).revokedAt);
  assert.equal((await f.client.get(b.capabilityId)).revokedAt, null);
  assert.equal(await f.client.revokeMatching(null, { reason: 'bridge_restarted' }), 1);
  assert.ok((await f.client.get(b.capabilityId)).revokedAt);
});

test('signed renewal IPC extends an active record but cannot revive a revoked record',async t=>{
  const f=await fixture(t);
  const row=validRecord();
  await f.client.put(row);
  const expiresAt=row.expiresAt+60000;
  assert.equal(await f.client.renew(row.capabilityId,{expiresAt}),true);
  assert.equal((await f.client.get(row.capabilityId)).expiresAt,expiresAt);
  await f.client.revoke(row.capabilityId);
  assert.equal(await f.client.renew(row.capabilityId,{expiresAt:expiresAt+60000}),false);
});
