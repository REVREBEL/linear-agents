import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHostDispatcher } from '../bridge/host-dispatch.mjs';
import { createAgentConnectBridgeDispatch } from '../../../bridge/orchestration/agent-connect-bridge-dispatch.mjs';

const now = () => 1796435000000;
const request = { requestId: '11111111-2222-4333-8444-555555555555',
  provider: 'chatgbt', role: 'review', sessionId: 'session-1234', message: 'Review fixture, no effects' };
const grant = { authorized: true, jobKey: 'job-12345678', tenantId: 'tenant-1234',
  issueId: 'issue-1234', repositoryId: 'REVREBEL/linear-agents', hostId: 'rebel-server',
  role: 'review', provider: 'chatgbt', agentId: 'chatgpt-cli',
  sessionId: request.sessionId, requestId: request.requestId,
  conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', expiresAt: now() + 60000 };
const job = { key: grant.jobKey, agent: grant.agentId, state: 'running',
  agentSessionId: grant.sessionId, issueId: grant.issueId, tenantId: grant.tenantId,
  repositoryId: grant.repositoryId, executionHost: grant.hostId };

async function fixture(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'abr106-dispatch-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
function make(dir, overrides = {}) {
  let calls = 0;
  const dispatch = createHostDispatcher({ stateRoot: dir, now, verifyAdmission: async () =>
    ({ ...grant, ...(overrides.grant || {}) }), send: async () => {
      calls++;
      if (overrides.fail) throw Error('Simulated SSH disconnect');
      if (overrides.delay) await overrides.delay();
      return 'MODEL TEXT ONLY';
    } });
  const bridge = createAgentConnectBridgeDispatch({
    jobStore: { get: async () => ({ ...job, ...(overrides.job || {}) }) },
    verifyAdmission: async () => ({ ...grant, ...(overrides.grant || {}) }),
    hostDispatcher: dispatch, now,
  });
  return { bridge, dispatch, calls: () => calls };
}
test('trust-bound dispatch, durable replay, no duplicate native send', async () => fixture(async dir => {
  const f = make(dir);
  const initial = await f.bridge.dispatch(null, request);
  assert.equal(initial.text, 'MODEL TEXT ONLY');
  assert.equal(initial.replay, false);
  const replay = await f.bridge.dispatch(null, request);
  assert.equal(replay.replay, true);
  assert.equal(f.calls(), 1);
}));
test('same request ID with different content fails closed', async () => fixture(async dir => {
  const f = make(dir);
  await f.bridge.dispatch(null, request);
  await assert.rejects(f.bridge.dispatch(null, { ...request, message: 'altered' }), /REPLAY_COLLISION/);
  assert.equal(f.calls(), 1);
}));
test('uncertain failure never re-launches on retry', async () => fixture(async dir => {
  const f = make(dir, { fail: true });
  await assert.rejects(f.bridge.dispatch(null, request), /OUTCOME_UNCERTAIN/);
  await assert.rejects(f.bridge.dispatch(null, request), /OUTCOME_UNCERTAIN/);
  assert.equal(f.calls(), 1);
}));
test('concurrent same request dispatch launches once', async () => fixture(async dir => {
  let release;
  const f = make(dir, { delay: () => new Promise(resolve => { release = resolve; }) });
  const first = f.bridge.dispatch(null, request);
  await new Promise(resolve => setTimeout(resolve, 20));
  await assert.rejects(f.bridge.dispatch(null, request), /OUTCOME_UNCERTAIN/);
  release();
  await first;
  assert.equal(f.calls(), 1);
}));
test('wrong scope, stale grant, wrong agent, role, host and missing UUID denied', async () => fixture(async dir => {
  for (const changes of [
    { grant: { expiresAt: now() - 1 } },
    { grant: { authorized: false } },
    { grant: { role: 'coding' } },
    { grant: { sessionId: 'foreign-session' } },
    { grant: { provider: 'oc' } },
    { grant: { conversationId: '' } },
    { job: { executionHost: 'foreign-host' } },
    { job: { agent: 'other-agent' } },
    { job: { state: 'completed' } },
    { job: { issueId: 'foreign-issue' } },
  ]) {
    const f = make(dir, changes);
    await assert.rejects(f.bridge.dispatch(null, request));
    assert.equal(f.calls(), 0);
  }
}));
test('injected dispatcher cannot authorize arbitrary callers without verifier', async () => fixture(async dir => {
  const f = make(dir);
  await assert.rejects(f.bridge.dispatch(null, { ...request, requestId: 'foreign-8888' }));
  assert.equal(f.calls(), 0);
}));

test('restricted sender pins independent local agent and remote GPT sessions', async () => {
  const { createLocalAgentSender } = await import('../bridge/local-agent-sender.mjs');
  const observations = [];
  const adapters = Object.fromEntries(['oc','ch','od','chatgbt'].map(id =>
    [id, { send: async ({ env }) => {
      observations.push({ id, env });
      return id + ':reply';
    }}]));
  const sender = createLocalAgentSender({
    readEnv: async () => ({
      CHATGPT_TRANSPORT: 'ssh', CHATGPT_UUID: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      OC_SESSION_ID: 'untrusted-default', CH_SESSION_ID: 'untrusted-default',
      OD_CONV_ID: 'untrusted-default',
    }),
    adapters,
  });
  for (const provider of ['oc','ch','od','chatgbt']) {
    const reply = await sender({ provider, role:'coding', sessionId: 'verified-session',
      conversationId: grant.conversationId, message: 'fixture' });
    assert.equal(reply, provider + ':reply');
  }
  assert.equal(observations[0].env.OC_SESSION_ID, grant.conversationId);
  assert.equal(observations[1].env.CH_SESSION_ID, grant.conversationId);
  assert.equal(observations[2].env.OD_CONV_ID, grant.conversationId);
  assert.equal(observations[3].env.CHATGPT_UUID, grant.conversationId);
  await assert.rejects(sender({ provider:'chatgbt', role:'review', sessionId:'one', message:'fixture' }), /PROVIDER_DENIED/);
  await assert.rejects(sender({ provider:'shell', role:'coding', sessionId:'one', message:'fixture' }), /PROVIDER_DENIED/);
});

test('fresh dispatcher instance replays durable completed receipt after restart', async () => fixture(async dir => {
  const original = make(dir);
  await original.bridge.dispatch(null, request);
  const restarted = make(dir);
  const resumed = await restarted.bridge.dispatch(null, request);
  assert.equal(resumed.replay, true);
  assert.equal(restarted.calls(), 0);
}));
test('native provider conversation must be pinned independently of Linear session', async () => fixture(async dir => {
  const f = make(dir, { grant: { provider:'oc', conversationId:'' } });
  const ocRequest = { ...request, provider:'oc' };
  await assert.rejects(f.bridge.dispatch(null, ocRequest), /PINNED_PROVIDER_CONVERSATION_REQUIRED/);
  assert.equal(f.calls(), 0);
}));
