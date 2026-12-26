import fs from "node:fs/promises";
import path from "node:path";
import { readBody, sendJson } from "../server/http-helpers.mjs";

/**
 * Handle verified Linear issue-completion cleanup requests.
 * Keeps the bridge's durable job store and Mac cleanup implementation injected
 * rather than introducing another owner of job or remote session state.
 */
export function createIssueCompletionRoute({
  sharedSecret, jobStore, cleanupMacTrae, osxProjectsRoot, jobsDir,
  onIssueCompletionHint = null,
}) {
  return async function handleIssueCompletionRoute(request, response, { url }) {
    if (request.method !== "POST" || url.pathname !== "/issue-completed") return false;
    if (request.headers.authorization !== `Bearer ${sharedSecret}`) {
      sendJson(response, 401, { ok: false, error: "Unauthorized" });
      return true;
    }
    const body = JSON.parse(await readBody(request));
    const issueId = body?.issueId;
    if (typeof issueId !== "string" || !/^[a-f0-9-]{36}$/i.test(issueId)) {
      sendJson(response, 400, { ok: false, error: "Invalid issueId" });
      return true;
    }
    // The root authority must verify the original admitted task while its
    // canonical taskFile still exists. Its acknowledgment only means a
    // durable operator intent is queued, NEVER that memory was approved.
    // Ordinary cleanup remains unchanged when no exact protected job is
    // pinned, the optional memory feature is off, or the root host refuses.
    let completionOutcome = {status:"denied"};
    if (typeof onIssueCompletionHint === "function") {
      try { completionOutcome = await onIssueCompletionHint({issueId}); }
      catch { completionOutcome = {status:"uncertain"}; }
    }
    // Only the protected root host knows the exact pinned job. An accepted
    // response retains that job alone. A lost reply MAY follow a successful
    // durable enqueue, so uncertainty conservatively retains local tasks
    // until reconciliation; explicit denial retains only prior durable marks.
    const approvedJobKey=completionOutcome?.status==="accepted" &&
      typeof completionOutcome.jobKey==="string" &&
      /^[A-Za-z0-9._:-]{1,256}$/.test(completionOutcome.jobKey)
      ? completionOutcome.jobKey : null;
    const uncertain=typeof onIssueCompletionHint==="function" &&
      completionOutcome?.status!=="denied" && approvedJobKey===null;
    async function preserveOriginalTask(record) {
      const preserve=record.memoryVerificationPending===true ||
        record.key===approvedJobKey || uncertain;
      if (preserve && record.memoryVerificationPending !== true) {
        await jobStore.transition(record.key, record.state, { memoryVerificationPending: true });
      }
      return preserve;
    }
    const records = await jobStore.findByIssueId(issueId);
    let cleaned = 0;
    let retained = 0;
    for (const record of records) {
      if (record.executionHost === "macos" && record.remoteTask) {
        if (record.inboxClearedAt) continue;
        await cleanupMacTrae({ job: {
          operation: "cleanup", agent: "trae",
          jobId: record.remoteTask.jobId,
          repository: record.remoteTask.repository,
          projectId: record.remoteTask.projectId,
          projectsRoot: osxProjectsRoot,
        } });
        await jobStore.transition(record.key, record.state, { inboxClearedAt: new Date().toISOString() });
        cleaned++;
        continue;
      }
      // Mock Agent task envelopes live in the protected runtime jobs directory,
      // not in a coding agent's .linear-agent inbox. Linear's verified issue
      // completion is the terminal signal for these operator-driven jobs.
      if (record.inboxClearedAt) continue;
      if (record.agent === "mock") {
        const deliveryId = record.deliveryId || record.jobId;
        const mockJobsDir = typeof jobsDir === "string" ? path.resolve(jobsDir, "mock") : null;
        const expectedFile = mockJobsDir && typeof deliveryId === "string" &&
          /^[A-Za-z0-9._-]{1,128}$/.test(deliveryId)
          ? path.join(mockJobsDir, `${deliveryId}.json`) : null;
        const file = typeof record.taskFile === "string" ? path.resolve(record.taskFile) : null;
        if (!expectedFile || file !== expectedFile) continue;
        // The same durable retention contract applies to protected Mock sources.
        if (await preserveOriginalTask(record)) {
          retained++;
          continue;
        }
        try {
          const stat = await fs.lstat(file);
          if (!stat.isFile() || stat.isSymbolicLink()) continue;
          await fs.unlink(file);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        const completedAt = new Date().toISOString();
        await jobStore.transition(record.key, "completed", {
          inboxClearedAt: completedAt,
          completionConfirmedAt: completedAt,
          note: "Linear issue completion confirmed; Mock Agent runtime task envelope cleaned",
        });
        cleaned++;
        continue;
      }
      // A prior authenticated completion already cleared this local inbox.
      // Replayed callbacks must not re-open or unlink an inaccessible old path.
      const file = record.taskFile;
      if (typeof file !== "string" || !file.endsWith(".json") ||
          !file.includes(path.sep + ".linear-agent" + path.sep + "projects" + path.sep) ||
          !file.includes(path.sep + "inbox" + path.sep)) continue;
      // Persist a root-accepted retention decision BEFORE acknowledging it.
      // Replayed callbacks may see denied/timeout root hints while a durable
      // native commit is pending; they must never erase the original task.
      if (await preserveOriginalTask(record)) {
        retained++;
        continue;
      }
      await fs.unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
      await jobStore.transition(record.key, record.state, { inboxClearedAt: new Date().toISOString() });
      cleaned++;
    }
    sendJson(response, 200, {
      ok: true, issueId, cleaned,
      ...(retained ? { memoryVerificationPending: true, retained } : {}),
    });
    return true;
  };
}
