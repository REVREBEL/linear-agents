import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const TOKEN_PREFIX = 'nbm1';
const TOKEN_SECRET = /^[A-Za-z0-9_-]{43}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ACTIVE_STATES = new Set(['launching', 'running']);
const APPROVED_AGENTS = new Set(['antigravity', 'chatgpt-cli', 'gemini']);
const APPROVED_TOOLS = new Set([
  'notebook_list', 'notebook_describe', 'source_list', 'source_read',
  'source_search', 'chat_ask', 'chat_start', 'chat_status', 'chat_cancel',
]);
const digest = token => createHash('sha256').update(token, 'utf8').digest('hex');

function parseToken(token) {
  if (typeof token !== 'string' || token.length > 160) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX ||
      !UUID.test(parts[1]) || !TOKEN_SECRET.test(parts[2])) return null;
  return { capabilityId: parts[1] };
}

function profileFor(registry, agentId) {
  const agent = registry?.agents?.find(item => item?.id === agentId);
  const workerName = agent?.worker?.deployedName;
  const grants = agent?.executionPolicy?.security?.mcpToolAllowlist;
  if (!APPROVED_AGENTS.has(agentId) || typeof workerName !== 'string' ||
      !/^[a-z0-9-]{1,128}$/.test(workerName) || !Array.isArray(grants)) return null;
  const allowedTools = grants
    .filter(value => typeof value === 'string' && value.startsWith('notebooklm/'))
    .map(value => value.slice('notebooklm/'.length))
    .filter(value => APPROVED_TOOLS.has(value));
  return allowedTools.length
    ? Object.freeze({ workerName, allowedTools: Object.freeze([...new Set(allowedTools)]) })
    : null;
}

function validateCapability(record, registry, nowMs) {
  if (!record || record.revokedAt != null ||
      !APPROVED_AGENTS.has(record.agent) ||
      typeof record.jobKey !== 'string' ||
      !record.jobKey.startsWith(record.agent + ':') ||
      !UUID.test(record.agentSessionId ?? '') ||
      !UUID.test(record.organizationId ?? '') ||
      typeof record.issueId !== 'string' || !record.issueId ||
      !Number.isSafeInteger(record.expiresAt) || record.expiresAt <= nowMs) return null;
  const profile = profileFor(registry, record.agent);
  if (!profile || record.workerName !== profile.workerName) return null;
  return profile;
}

export function createNotebookLmCapabilityAuthenticator({
  capabilityStore, registry, now = () => Date.now(),
}) {
  if (typeof capabilityStore?.get !== 'function' ||
      !Array.isArray(registry?.agents) || typeof now !== 'function') {
    throw TypeError('NOTEBOOKLM_CAPABILITY_AUTHENTICATOR_CONFIGURATION_REQUIRED');
  }
  async function authenticate(token) {
    const parsed = parseToken(token);
    if (!parsed) return null;
    const record = await capabilityStore.get(parsed.capabilityId);
    if (!record || record.capabilityId !== parsed.capabilityId ||
        typeof record.tokenHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(record.tokenHash)) return null;
    const supplied = Buffer.from(digest(token), 'hex');
    const expected = Buffer.from(record.tokenHash, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;
    const profile = validateCapability(record, registry, now());
    if (!profile) return null;
    return Object.freeze({
      identityKey: parsed.capabilityId,
      capabilityId: parsed.capabilityId,
      jobKey: record.jobKey,
      agentId: record.agent,
      workerName: profile.workerName,
      agentSessionId: record.agentSessionId,
      tenantId: record.organizationId,
      issueId: record.issueId,
      allowedTools: profile.allowedTools,
      expiresAt: record.expiresAt,
    });
  }
  return Object.freeze({ authenticate });
}

export function createNotebookLmCapabilityAuthority({
  jobStore, capabilityStore, registry, enabled = false,
  now = () => Date.now(), ttlMs = 4 * 60 * 60_000,
}) {
  if (typeof jobStore?.get !== 'function' ||
      typeof jobStore?.update !== 'function' ||
      typeof capabilityStore?.put !== 'function' ||
      typeof capabilityStore?.get !== 'function' ||
      typeof capabilityStore?.revoke !== 'function' ||
      !Array.isArray(registry?.agents) || typeof now !== 'function' ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 60_000 || ttlMs > 12 * 60 * 60_000) {
    throw TypeError('NOTEBOOKLM_CAPABILITY_AUTHORITY_CONFIGURATION_REQUIRED');
  }
  const authenticator = createNotebookLmCapabilityAuthenticator({
    capabilityStore, registry, now,
  });

  async function issue({ jobKey } = {}) {
    if (!enabled || typeof jobKey !== 'string' || !jobKey) {
      throw Error('NOTEBOOKLM_CAPABILITY_ISSUANCE_DISABLED');
    }
    const capabilityId = randomUUID();
    const token = TOKEN_PREFIX + '.' + capabilityId + '.' +
      randomBytes(32).toString('base64url');
    const tokenHash = digest(token);
    const issuedAt = now();
    const expiresAt = issuedAt + ttlMs;
    let stored = false;
    try {
      const record = await jobStore.update(jobKey, async current => {
        const profile = profileFor(registry, current.agent);
        if (!ACTIVE_STATES.has(current.state) || !profile ||
            !UUID.test(current.agentSessionId ?? '') ||
            !UUID.test(current.organizationId ?? '') ||
            typeof current.issueId !== 'string' || !current.issueId) {
          throw Error('NOTEBOOKLM_CAPABILITY_JOB_NOT_AUTHORIZED');
        }
        if (current.notebooklmCapabilityHash &&
            current.notebooklmCapabilityRevokedAt == null &&
            current.notebooklmCapabilityExpiresAt > issuedAt) {
          throw Error('NOTEBOOKLM_CAPABILITY_ALREADY_ACTIVE');
        }
        await capabilityStore.put({
          capabilityId, tokenHash, jobKey: current.key,
          agent: current.agent, workerName: profile.workerName,
          agentSessionId: current.agentSessionId,
          organizationId: current.organizationId,
          issueId: current.issueId, issuedAt, expiresAt,
          revokedAt: null,
        });
        stored = true;
        return {
          notebooklmCapabilityId: capabilityId,
          notebooklmCapabilityHash: tokenHash,
          notebooklmCapabilityIssuedAt: issuedAt,
          notebooklmCapabilityExpiresAt: expiresAt,
          notebooklmCapabilityAgentId: current.agent,
          notebooklmCapabilitySessionId: current.agentSessionId,
          notebooklmCapabilityTenantId: current.organizationId,
          notebooklmCapabilityIssueId: current.issueId,
          notebooklmCapabilityWorkerName: profile.workerName,
          notebooklmCapabilityRevokedAt: null,
        };
      });
      return Object.freeze({ token, capabilityId, expiresAt: record.notebooklmCapabilityExpiresAt });
    } catch (error) {
      if (stored) await capabilityStore.revoke(capabilityId, {
        at: now(), reason: 'issuance_rollback',
      }).catch(() => {});
      throw error;
    }
  }

  async function revoke({ jobKey, reason = 'execution_ended' } = {}) {
    if (typeof jobKey !== 'string' || !jobKey) return false;
    const record = await jobStore.update(jobKey, async current => {
      if (!current.notebooklmCapabilityId ||
          current.notebooklmCapabilityRevokedAt != null) return {};
      await capabilityStore.revoke(current.notebooklmCapabilityId, {
        at: now(), reason,
      });
      return {
        notebooklmCapabilityRevokedAt: new Date(now()).toISOString(),
        notebooklmCapabilityRevokeReason:
          /^[a-z0-9_-]{1,64}$/.test(reason) ? reason : 'execution_ended',
      };
    });
    return record.notebooklmCapabilityRevokedAt != null;
  }

  return Object.freeze({
    issue,
    authenticate: authenticator.authenticate,
    revoke,
  });
}
