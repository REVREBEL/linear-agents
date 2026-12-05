// ABR-106: opt-in Bridge side binding. Not an ingress, listener or provider launcher.
// The current canonical job ledger and independent admission verifier own authority.
const DENY = () => Error('AGENT_CONNECT_BRIDGE_SCOPE_DENIED');
const PROVIDERS = new Set(['oc', 'ch', 'od', 'chatgbt']);
export function createAgentConnectBridgeDispatch({ jobStore, verifyAdmission,
  hostDispatcher, now = Date.now }) {
  if (typeof jobStore?.get !== 'function' ||
      typeof verifyAdmission !== 'function' ||
      typeof hostDispatcher?.dispatch !== 'function') throw DENY();
  return Object.freeze({
    async dispatch(admission, { requestId, provider, role, sessionId, message }) {
      // Trusted verification cannot be supplied by a prompt, a session result,
      // an arbitrary caller-provided job object or a GitHub webhook.
      const grant = await verifyAdmission(admission);
      if (!grant || grant.authorized !== true || !PROVIDERS.has(provider) ||
          grant.provider !== provider || grant.role !== role ||
          grant.sessionId !== sessionId || grant.requestId !== requestId ||
          !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now() ||
          grant.expiresAt > now() + 3600000) throw DENY();
      const job = await jobStore.get(grant.jobKey);
      if (!job || !['running', 'launching', 'awaiting_external'].includes(job.state) ||
          job.key !== grant.jobKey || job.agentSessionId !== sessionId ||
          job.issueId !== grant.issueId || job.tenantId !== grant.tenantId ||
          job.repositoryId !== grant.repositoryId || job.executionHost !== grant.hostId ||
          job.agent !== grant.agentId) throw DENY();
      // The local durable dispatcher verifies the scope again. It can only
      // route a message, never create PRs or authorize Linear state changes.
      return hostDispatcher.dispatch({ requestId, provider, role, sessionId, message });
    },
  });
}
