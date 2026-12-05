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
          typeof grant.operationId !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(grant.operationId) ||
          !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now() ||
          grant.expiresAt > now() + 3600000) throw DENY();
      const assertLive = async () => {
        const job = await jobStore.get(grant.jobKey);
        // Canonical job records have organizationId and repositoryRoot;
        // the repository ID is part of verified routing, not a persisted
        // substitute for the canonical repository root.
        if (!job || !['running', 'launching', 'awaiting_external'].includes(job.state) ||
            job.key !== grant.jobKey || job.agentSessionId !== sessionId ||
            job.issueId !== grant.issueId ||
            job.organizationId !== grant.tenantId ||
            job.repositoryRoot !== grant.repositoryRoot ||
            job.branch !== grant.branch ||
            job.executionHost !== grant.hostId ||
            job.agent !== grant.agentId) throw DENY();
      };
      await assertLive();
      return hostDispatcher.dispatch({ requestId, provider, role, sessionId,
        message, assertLive });

    },
  });
}
