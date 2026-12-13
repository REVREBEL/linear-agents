import { isValidMockCompletionUrl } from "../../integrations/mock-completion-url.mjs";
/**
 * Resolve job routing, synchronize agent credentials, and verify the
 * ChatGPT CLI runtime before the durable delivery claim is written.
 * Dependencies remain owned by the original bridge runtime.
 */
export async function preflightLinearJob({
  job, agent, sharedSecret, resolveJobRoute, syncLinearCredential,
  checkOpenCodeReady, managedSubmission = false,
}) {
  // The sequence matters: a failed route, token synchronization, or runtime
  // readiness check must not create a partially accepted delivery claim.
  const route = await resolveJobRoute(job);
  if (managedSubmission && (!route.ok || route.executionHost !== "bridge-server")) {
    return { route, credential: null, rejection: { status: 503, body: {
      ok: false, accepted: false, error: "Managed submission requires an approved local route",
    } } };
  }
  if (agent === "mock" && route.ok) {
    const completionUrl = job.completionUrl || job.payload?.data?.completionUrl;
    if (!isValidMockCompletionUrl(completionUrl)) {
      return { route, credential: null, rejection: { status: 422, body: {
        ok: false, accepted: false, error: "Invalid Mock Agent completion endpoint",
      } } };
    }
  }
  // Mock Agent uses its Worker OAuth installation for Linear API activity; it has no local CLI credential to persist.
  const credential = route.ok && !managedSubmission && agent !== "mock" ? await syncLinearCredential({
    agent,
    repositoryRoot: route.repositoryRoot,
    organizationId: job.organizationId,
    completionUrl: job.completionUrl || job.payload?.data?.completionUrl,
    sharedSecret,
    persist: route.executionHost !== "macos",
  }) : null;
  if (agent === "chatgpt-cli") {
    try {
      await checkOpenCodeReady();
    } catch (error) {
      return {
        route, credential,
        rejection: {
          status: 503,
          body: {
            ok: false, accepted: false,
            error: "OpenCode ChatGPT runtime not ready: " + error.message,
          },
        },
      };
    }
  }
  return { route, credential, rejection: null };
}
