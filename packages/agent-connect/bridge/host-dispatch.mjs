// ABR-106: explicit, locally injected Bridge authority; never a public listener.
// The caller supplies a trusted admission verifier and a restricted adapter.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, open, lstat, rm, readdir } from 'node:fs/promises';
import path from 'node:path';

const ID = /^[a-zA-Z0-9_-]{8,128}$/;
const SHA = /^[0-9a-f]{64}$/;
const CLEAN = /^[a-zA-Z0-9_./-]{1,256}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ROLES = new Set(['coding', 'review']);
const PROVIDERS = new Set(['oc', 'ch', 'od', 'chatgbt']);
const STATES = new Set(['accepted', 'running', 'completed', 'uncertain', 'expired']);
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const deny = code => Error('AGENT_CONNECT_' + code);

function validate(request, grant, now) {
  if (!request || !grant || grant.authorized !== true || !ROLES.has(grant.role) ||
      !PROVIDERS.has(grant.provider) || !ID.test(request.requestId || '') ||
      !ID.test(grant.jobKey || '') || !ID.test(grant.sessionId || '') ||
      !ID.test(grant.tenantId || '') || !ID.test(grant.issueId || '') ||
      !REPO.test(grant.repositoryId || '') || !ID.test(grant.hostId || '') ||
      !CLEAN.test(grant.repositoryRoot || '') || !grant.repositoryRoot.startsWith('/') ||
      !CLEAN.test(grant.branch || '') || !ID.test(grant.operationId || '') ||
      !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now() ||
      grant.expiresAt > now() + 3600000 || grant.requestId !== request.requestId ||
      request.provider !== grant.provider || request.role !== grant.role ||
      request.sessionId !== grant.sessionId ||
      typeof request.message !== 'string' || !request.message.trim() ||
      Buffer.byteLength(request.message) > 16000) throw deny('ADMISSION_DENIED');
  // Canonical Linear session and native provider conversation are distinct
  // identifiers. A fresh native session must be created and verified before
  // this interface accepts a message.
  if (typeof grant.conversationId !== 'string' ||
      !/^[a-zA-Z0-9_-]{3,128}$/.test(grant.conversationId.replaceAll('-', '_')))
    throw deny('PINNED_PROVIDER_CONVERSATION_REQUIRED');
  if (grant.provider === 'chatgbt' &&
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(grant.conversationId))
    throw deny('CHAT_UUID_REQUIRED');
  if (grant.provider === 'chatgbt' &&
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(request.requestId))
    throw deny('SSH_CORRELATION_ID_REQUIRED');
  if (grant.provider === 'chatgbt' &&
      Buffer.byteLength(JSON.stringify({ version: 1, operation: 'send',
        requestId: request.requestId, conversationId: grant.conversationId,
        message: request.message }) + '\n', 'utf8') > 20000)
    throw deny('SSH_ENVELOPE_TOO_LARGE');
}

async function syncDirectory(dir) {
  const fd = await open(dir, 'r');
  try { await fd.sync(); } finally { await fd.close(); }
}
async function privateDirectory(dir, create = false) {
  if (create) await mkdir(dir, { mode: 0o700 });
  const st = await lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.() ||
      (st.mode & 0o077) !== 0) throw deny('PRIVATE_STATE_REQUIRED');
  return dir;
}
async function atomicJson(file, value) {
  const tmp = file + '.' + (await import('node:crypto')).randomUUID() + '.new';
  let committed = false;
  try {
    const fd = await open(tmp, 'wx', 0o600);
    try { await fd.writeFile(JSON.stringify(value)); await fd.sync(); }
    finally { await fd.close(); }
    await rename(tmp, file);
    await syncDirectory(path.dirname(file));
    committed = true;
  } finally {
    if (!committed) await rm(tmp, { force: true });
  }
}
async function load(file) {
  const stat = await lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0) throw deny('PRIVATE_STATE_REQUIRED');
  return JSON.parse(await readFile(file, 'utf8'));
}
async function makePrivate(dir) {
  await mkdir(dir, { mode: 0o700 });
  await privateDirectory(dir);
  await syncDirectory(path.dirname(dir));
}
function diagnostic(error) {
  const message = String(error?.message || '');
  return message.includes('TIMEOUT') ? 'timeout' :
    message.includes('INVALID_RESPONSE') ? 'invalid_response' :
    message.includes('PROVIDER') ? 'provider' : 'unknown_effect';
}
export function createHostDispatcher({ stateRoot, verifyAdmission, send, now = Date.now,
  beforeSend = async () => {}, deadlineMs = 180000 }) {
  if (!path.isAbsolute(stateRoot || '') || stateRoot === '/' ||
      typeof verifyAdmission !== 'function' || typeof send !== 'function' ||
      typeof now !== 'function' || typeof beforeSend !== 'function' ||
      !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 300000)
    throw deny('CONFIG_DENIED');
  const root = path.join(stateRoot, 'bridge-dispatch');
  return Object.freeze({
    async dispatch(request) {
      // Authorization always precedes durable record readback, including replay.
      const grant = await verifyAdmission(request);
      validate(request, grant, now);
      const key = request.requestId;
      const scope = [grant.jobKey, grant.agentId, grant.tenantId, grant.issueId,
        grant.sessionId, grant.repositoryId, grant.repositoryRoot, grant.branch,
        grant.hostId, grant.role, grant.provider, grant.conversationId,
        grant.operationId, request.message];
      const digest = hash(scope);
      // The operation identity excludes requestId. A distinct request ID
      // must never restart an uncertain (or already completed) logical turn.
      const operationKey = hash([grant.jobKey, grant.agentId, grant.tenantId,
        grant.issueId, grant.sessionId, grant.repositoryId, grant.repositoryRoot,
        grant.branch, grant.hostId, grant.role, grant.provider,
        grant.conversationId, grant.operationId]);
      await privateDirectory(stateRoot);
      try { await makePrivate(root); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      await privateDirectory(root);
      // Bound retained records. Reaching capacity refuses new dispatch rather
      // than deleting idempotency tombstones and replaying old operations.
      if ((await readdir(root)).length > 10000) throw deny('JOURNAL_CAPACITY');
      const dir = path.join(root, key);
      const file = path.join(dir, 'record.json');
      const opRoot = path.join(root, 'operations');
      try { await makePrivate(opRoot); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      await privateDirectory(opRoot);
      const operationDir = path.join(opRoot, operationKey);
      // A conversation claim serializes distinct turns; an interrupted
      // conversation stays blocked for explicit reconciliation.
      const conversationRoot = path.join(root, 'conversations');
      try { await makePrivate(conversationRoot); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      await privateDirectory(conversationRoot);
      const conversationLock = path.join(conversationRoot,
        hash([grant.provider, grant.conversationId]));
      try {
        await makePrivate(dir);
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        await privateDirectory(dir);
        let existing;
        try { existing = await load(file); }
        catch (readError) {
          if (readError.code === 'ENOENT') throw deny('OUTCOME_UNCERTAIN');
          throw readError;
        }
        if (existing.digest !== digest || !SHA.test(existing.digest || ''))
          throw deny('REPLAY_COLLISION');
        if (!STATES.has(existing.state)) throw deny('JOURNAL_CORRUPT');
        if (existing.state === 'expired') throw deny('REPLAY_EXPIRED');
        if (existing.state === 'completed') return Object.freeze({
          requestId: key, state: 'completed', replay: true, text: existing.text,
        });
        throw deny('OUTCOME_UNCERTAIN');
      }
      try {
        await makePrivate(operationDir);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        throw deny('OUTCOME_UNCERTAIN');
      }
      try { await makePrivate(conversationLock); }
      catch (error) {
        if (error.code === 'EEXIST') throw deny('CONVERSATION_BUSY_OR_UNCERTAIN');
        throw error;
      }
      const record = { version: 1, requestId: key, digest, operationKey,
        provider: grant.provider, jobKey: grant.jobKey, agentId: grant.agentId,
        state: 'accepted', updatedAt: now() };
      // A restart must see this claim before any provider effect begins.
      await atomicJson(file, record);
      try {
        await atomicJson(file, { ...record, state: 'running', updatedAt: now() });
        await beforeSend({ grant, request });
        if (typeof request.assertLive !== 'function') throw deny('LIVE_JOB_CHECK_REQUIRED');
        await request.assertLive();
        // The deadline cannot prove cancellation of a provider effect.
        // A timeout always leaves an uncertain record and blocks retries.
        const controller = new AbortController();
        const resultPromise = Promise.resolve().then(() => send({
          provider: grant.provider, role: grant.role, message: request.message,
          conversationId: grant.conversationId,
          sessionId: grant.sessionId, requestId: key, signal: controller.signal,
        }));
        let timer;
        const response = await Promise.race([resultPromise,
          new Promise((_, reject) => { timer = setTimeout(
            () => { controller.abort(); reject(deny('TIMEOUT_OUTCOME_UNCERTAIN')); }, deadlineMs); })])
          .finally(() => clearTimeout(timer));
        if (typeof response !== 'string' || Buffer.byteLength(response) > 65536)
          throw deny('INVALID_RESPONSE');
        await atomicJson(file, { ...record, state: 'completed',
          text: response, updatedAt: now() });
        // Cleanup only the conversation admission lock after a proven,
        // durable completion. Keep operation tombstone for idempotency.
        await rm(conversationLock, { recursive: true });
        await syncDirectory(conversationRoot);
        return Object.freeze({ requestId: key, state: 'completed', replay: false, text: response });
      } catch (error) {
        try {
          await atomicJson(file, { ...record, state: 'uncertain',
            diagnostic: diagnostic(error), updatedAt: now() });
        } catch { /* Existing claim still prevents replay if journaling fails. */ }
        throw deny('OUTCOME_UNCERTAIN');
      }

    },
  });
}

// Maintenance compacts old successful responses without deleting immutable
// operation claims or request IDs. An expired response must fail closed.
export async function compactCompletedResponses({ stateRoot, olderThanMs = 2592000000,
  now = Date.now }) {
  if (!path.isAbsolute(stateRoot || '') || stateRoot === '/' ||
      !Number.isSafeInteger(olderThanMs) || olderThanMs < 60000 ||
      typeof now !== 'function') throw deny('CONFIG_DENIED');
  const root = path.join(stateRoot, 'bridge-dispatch');
  await privateDirectory(stateRoot);
  await privateDirectory(root);
  let count = 0;
  for (const name of await readdir(root)) {
    if (!ID.test(name) || name === 'operations' || name === 'conversations') continue;
    const dir = path.join(root, name);
    await privateDirectory(dir);
    const file = path.join(dir, 'record.json');
    let record;
    try { record = await load(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (record.state !== 'completed' ||
        !Number.isSafeInteger(record.updatedAt) ||
        now() - record.updatedAt < olderThanMs) continue;
    const { text: _discarded, ...safe } = record;
    await atomicJson(file, { ...safe, state: 'expired' });
    count++;
  }
  return count;
}
