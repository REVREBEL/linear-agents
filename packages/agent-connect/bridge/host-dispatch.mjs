// ABR-106: explicit, locally injected Bridge authority; never a public listener.
// The caller supplies a trusted admission verifier and a restricted adapter.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';

const ID = /^[a-zA-Z0-9_-]{8,128}$/;
const SHA = /^[0-9a-f]{64}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ROLES = new Set(['coding', 'review']);
const PROVIDERS = new Set(['oc', 'ch', 'od', 'chatgbt']);
const STATES = new Set(['accepted', 'running', 'completed', 'uncertain']);
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const deny = code => Error('AGENT_CONNECT_' + code);

function validate(request, grant, now) {
  if (!request || !grant || grant.authorized !== true || !ROLES.has(grant.role) ||
      !PROVIDERS.has(grant.provider) || !ID.test(request.requestId || '') ||
      !ID.test(grant.jobKey || '') || !ID.test(grant.sessionId || '') ||
      !ID.test(grant.tenantId || '') || !ID.test(grant.issueId || '') ||
      !REPO.test(grant.repositoryId || '') || !ID.test(grant.hostId || '') ||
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
}

async function atomicJson(file, value) {
  const tmp = file + '.new';
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
  await rename(tmp, file);
}
async function load(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}
export function createHostDispatcher({ stateRoot, verifyAdmission, send, now = Date.now }) {
  if (!path.isAbsolute(stateRoot || '') || stateRoot === '/' ||
      typeof verifyAdmission !== 'function' || typeof send !== 'function' ||
      typeof now !== 'function') throw deny('CONFIG_DENIED');
  const root = path.join(stateRoot, 'bridge-dispatch');
  return Object.freeze({
    async dispatch(request) {
      // Authorization always precedes durable record readback, including replay.
      const grant = await verifyAdmission(request);
      validate(request, grant, now);
      const key = request.requestId;
      const scope = [grant.jobKey, grant.tenantId, grant.issueId, grant.sessionId,
        grant.repositoryId, grant.hostId, grant.role, grant.provider, grant.conversationId || '',
        request.message];
      const digest = hash(scope);
      await mkdir(root, { recursive: true, mode: 0o700 });
      const dir = path.join(root, key);
      const file = path.join(dir, 'record.json');
      try {
        await mkdir(dir, { mode: 0o700 });
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let existing;
        try { existing = await load(file); }
        catch (readError) {
          if (readError.code === 'ENOENT') throw deny('OUTCOME_UNCERTAIN');
          throw readError;
        }
        if (existing.digest !== digest || !SHA.test(existing.digest || '')) throw deny('REPLAY_COLLISION');
        if (!STATES.has(existing.state)) throw deny('JOURNAL_CORRUPT');
        if (existing.state === 'completed') return Object.freeze({
          requestId: key, state: 'completed', replay: true, text: existing.text,
        });
        throw deny('OUTCOME_UNCERTAIN');
      }
      const record = { version: 1, requestId: key, digest, provider: grant.provider,
        jobKey: grant.jobKey, state: 'accepted', updatedAt: now() };
      // Never dispatch before the durable admission record is committed.
      await atomicJson(file, record);
      try {
        await atomicJson(path.join(dir, 'running.json'), { ...record, state: 'running', updatedAt: now() });
        await rename(path.join(dir, 'running.json'), file);
        // No model-controlled data can become a trusted job completion receipt.
        const response = await send({
          provider: grant.provider, role: grant.role, message: request.message,
          conversationId: grant.conversationId || '',
          sessionId: grant.sessionId, requestId: key,
        });
        if (typeof response !== 'string' || Buffer.byteLength(response) > 1048576)
          throw deny('INVALID_RESPONSE');
        const completed = { ...record, state: 'completed', text: response, updatedAt: now() };
        await atomicJson(path.join(dir, 'completed.json'), completed);
        await rename(path.join(dir, 'completed.json'), file);
        return Object.freeze({ requestId: key, state: 'completed', replay: false, text: response });
      } catch (error) {
        // A crashed or disconnected provider may already have executed. Do not retry.
        const uncertain = { ...record, state: 'uncertain', updatedAt: now() };
        try {
          await atomicJson(path.join(dir, 'uncertain.json'), uncertain);
          await rename(path.join(dir, 'uncertain.json'), file);
        } catch { /* Missing/broken journal also denies replay. */ }
        throw deny('OUTCOME_UNCERTAIN');
      }
    },
  });
}
