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
  issueId: 'issue-1234', repositoryId: 'REVREBEL/linear-agents',
  repositoryRoot: '/opt/workspaces/sandbox', branch: 'agent/test-branch', hostId: 'rebel-server',
  operationId: 'turn-0000001', role: 'review', provider: 'chatgbt', agentId: 'chatgpt-cli',
  sessionId: request.sessionId, requestId: request.requestId,
  conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', expiresAt: now() + 60000 };
const job = { key: grant.jobKey, agent: grant.agentId, state: 'running',
  agentSessionId: grant.sessionId, issueId: grant.issueId, tenantId: grant.tenantId,
  organizationId: grant.tenantId, repositoryRoot: grant.repositoryRoot,
  branch: grant.branch, executionHost: grant.hostId };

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
  let release, markEntered;
  const entered = new Promise(resolve => { markEntered = resolve; });
  const f = make(dir, { delay: () => {
    markEntered();
    return new Promise(resolve => { release = resolve; });
  } });
  const first = f.bridge.dispatch(null, request);
  let readyTimeout;
  try {
    await Promise.race([entered, new Promise((_, reject) => {
      readyTimeout = setTimeout(() => reject(new Error('Provider callback did not start')), 5000);
    })]);
  } finally { clearTimeout(readyTimeout); }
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
    { job: { repositoryRoot: '/other/repo' } },
    { job: { branch: 'different-branch' } },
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

test('restricted sender pins independent local agent and remote GPT sessions', async () => fixture(async dir => {
  const { createLocalAgentSender } = await import('../bridge/local-agent-sender.mjs');
  const observations = [];
  const adapters = Object.fromEntries(['oc','ch','od','chatgbt'].map(id =>
    [id, { send: async ({ env }) => {
      observations.push({ id, env });
      return id + ':reply';
    }}]));
  const sender = createLocalAgentSender({
    readEnv: async () => ({
      CHAT_DIR: dir,
      CHATGPT_TRANSPORT: 'ssh', CHATGPT_UUID: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      OC_SESSION_ID: 'untrusted-default', CH_SESSION_ID: 'untrusted-default',
      OD_CONV_ID: 'untrusted-default',
    }),
    adapters,
  });
  for (const provider of ['oc','ch','od','chatgbt']) {
    const reply = await sender({ provider, role:'coding', sessionId: 'verified-session',
      conversationId: grant.conversationId, message: 'fixture', requestId: request.requestId });
    assert.equal(reply, provider + ':reply');
  }
  assert.equal(observations[0].env.OC_SESSION_ID, grant.conversationId);
  assert.equal(observations[1].env.CH_SESSION_ID, grant.conversationId);
  assert.equal(observations[2].env.OD_CONV_ID, grant.conversationId);
  assert.equal(observations[3].env.CHATGPT_UUID, grant.conversationId);
  await assert.rejects(sender({ provider:'chatgbt', role:'review', sessionId:'one', message:'fixture', requestId: request.requestId }), /PROVIDER_DENIED/);
  await assert.rejects(sender({ provider:'shell', role:'coding', sessionId:'one', message:'fixture', requestId: request.requestId }), /PROVIDER_DENIED/);
}));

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

test('new request ID cannot replay the same verified operation after success', async () => fixture(async dir => {
  let calls = 0;
  const sender = createHostDispatcher({
    stateRoot: dir, now,
    verifyAdmission: async r => ({ ...grant, requestId: r.requestId }),
    send: async () => { calls++; return 'done'; },
  });
  const a = { ...request, assertLive: async () => {} };
  await sender.dispatch(a);
  const b = { ...a, requestId: '66666666-7777-4888-9999-aaaaaaaaaaaa' };
  await assert.rejects(sender.dispatch(b), /OUTCOME_UNCERTAIN/);
  assert.equal(calls, 1);
}));

test('fresh request ID is blocked after an uncertain outcome', async () => fixture(async dir => {
  let calls = 0;
  const sender = createHostDispatcher({
    stateRoot: dir, now,
    verifyAdmission: async r => ({ ...grant, requestId: r.requestId }),
    send: async () => { calls++; throw Error('provider disconnect'); },
  });
  const a = { ...request, assertLive: async () => {} };
  await assert.rejects(sender.dispatch(a), /OUTCOME_UNCERTAIN/);
  await assert.rejects(sender.dispatch({
    ...a, requestId: '66666666-7777-4888-9999-aaaaaaaaaaaa',
  }), /OUTCOME_UNCERTAIN/);
  assert.equal(calls, 1);
}));

test('distinct concurrent operations in one conversation never interleave', async () => fixture(async dir => {
  let release;
  let entered;
  const ready = new Promise(resolve => { entered = resolve; });
  let calls = 0;
  const sender = createHostDispatcher({
    stateRoot: dir, now,
    verifyAdmission: async r => ({ ...grant, requestId: r.requestId,
      operationId: r.requestId }),
    send: async () => {
      calls++;
      entered();
      await new Promise(resolve => { release = resolve; });
      return 'done';
    },
  });
  const first = sender.dispatch({ ...request, assertLive: async () => {} });
  await ready;
  await assert.rejects(sender.dispatch({
    ...request, requestId: '66666666-7777-4888-9999-aaaaaaaaaaaa',
    message: 'different turn', assertLive: async () => {},
  }), /CONVERSATION_BUSY/);
  release();
  await first;
  assert.equal(calls, 1);
}));

test('terminal transition before native provider send is rejected', async () => fixture(async dir => {
  let reads = 0;
  let calls = 0;
  const host = createHostDispatcher({
    stateRoot: dir, now,
    verifyAdmission: async () => grant,
    send: async () => { calls++; return 'unexpected'; },
  });
  const bridge = createAgentConnectBridgeDispatch({
    jobStore: { get: async () => ({ ...job, state: ++reads > 1 ? 'completed' : 'running' }) },
    verifyAdmission: async () => grant,
    hostDispatcher: host, now,
  });
  await assert.rejects(bridge.dispatch(null, request), /OUTCOME_UNCERTAIN/);
  assert.equal(calls, 0);
  assert.equal(reads, 2);
}));

test('hung provider times out with uncertain receipt and cannot be replayed', async () =>
  fixture(async dir => {
    let calls = 0;
    const sender = createHostDispatcher({
      stateRoot: dir, now, deadlineMs: 15,
      verifyAdmission: async () => grant,
      send: async () => { calls++; return new Promise(() => {}); },
    });
    const req = { ...request, assertLive: async () => {} };
    await assert.rejects(sender.dispatch(req), /OUTCOME_UNCERTAIN/);
    await assert.rejects(sender.dispatch(req), /OUTCOME_UNCERTAIN/);
    assert.equal(calls, 1);
    const { readFile } = await import('node:fs/promises');
    const data = JSON.parse(await readFile(path.join(dir, 'bridge-dispatch',
      request.requestId, 'record.json'), 'utf8'));
    assert.equal(data.state, 'uncertain');
    assert.equal(data.diagnostic, 'timeout');
  }));

test('world-readable state directories cannot forge replay records', async () => fixture(async dir => {
  const { chmod } = await import('node:fs/promises');
  const f = make(dir);
  await chmod(dir, 0o755);
  try {
    await assert.rejects(f.bridge.dispatch(null, request), /PRIVATE_STATE_REQUIRED/);
    assert.equal(f.calls(), 0);
  } finally {
    await chmod(dir, 0o700);
  }
}));

test('completed response can expire without deleting idempotency tombstones', async () =>
  fixture(async dir => {
    const { compactCompletedResponses } = await import('../bridge/host-dispatch.mjs');
    const f = make(dir);
    await f.bridge.dispatch(null, request);
    const count = await compactCompletedResponses({
      stateRoot: dir, olderThanMs: 60000, now: () => now() + 60001,
    });
    assert.equal(count, 1);
    await assert.rejects(f.bridge.dispatch(null, request), /REPLAY_EXPIRED/);
    assert.equal(f.calls(), 1);
  }));

test('oversized JSON-escaped SSH envelope is rejected before any journal claim', async () =>
  fixture(async dir => {
    const f = make(dir);
    await assert.rejects(f.bridge.dispatch(null, { ...request,
      message: 'x' + '\n'.repeat(11000),
    }), /SSH_ENVELOPE_TOO_LARGE/);
    assert.equal(f.calls(), 0);
    const { access } = await import('node:fs/promises');
    await assert.rejects(access(path.join(dir, 'bridge-dispatch')), /ENOENT/);
  }));
