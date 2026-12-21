import fs from "node:fs/promises";
import crypto from "node:crypto";
import path from "node:path";
import { claimDigest, reviewSessionKey, UUID, outcomeDigest } from "./review-session-proof.mjs";
import { githubReviewChangeKey, buildGithubReviewPrompt } from "../../integrations/github-events.mjs";

// A pending review belongs to the ChatGPT *user* review queue, never the
// ChatGPT CLI Linear agent session. All storage is local, mode 0600.
export function createReviewInbox(jobsDir) {
  const dir = path.join(jobsDir, "github-events", "review-inbox");
  const file = key => path.join(dir, key + ".json");
  const allowed = new Set(["pending", "claimed", "reviewed", "blocked"]);
  async function syncDirectory() {
    const handle = await fs.open(dir, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  }
  async function durableWrite(filename, record) {
    const handle = await fs.open(filename, "wx", 0o600);
    try { await handle.writeFile(JSON.stringify(record, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
  }
  async function get(key) {
    if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) throw Error("Invalid review ID");
    try { return JSON.parse(await fs.readFile(file(key), "utf8")); }
    catch (e) { if (e.code === "ENOENT") return null; throw e; }
  }
  async function update(key, mutate) {
    if (typeof key !== "string" || !/^[0-9a-f]{64}$/.test(key)) throw Error("Invalid review ID");
    // Atomic per-review lock works across bridge processes, not just JS turns.
    const lock = file(key) + ".lock";
    // Concurrent requests wait for the existing atomic lock instead of
    // failing with EEXIST. Stale locks fail closed after a bounded wait.
    let acquired = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        await fs.mkdir(lock, { mode: 0o700 });
        acquired = true;
        break;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
    if (!acquired) throw Error("Review inbox busy; existing lock requires reconciliation");
    try {
      const record = await get(key);
      if (!record) return null;
      const next = mutate(record);
      if (!allowed.has(next.state)) throw Error("Invalid review state");
      const tmp = file(key) + "." + process.pid + "." + crypto.randomUUID() + ".tmp";
      try {
        await durableWrite(tmp, next);
        await fs.rename(tmp, file(key));
        await syncDirectory();
      } finally { await fs.rm(tmp, { force: true }); }
      return next;
    } finally {
      await fs.rmdir(lock);
    }
  }
  return {
    get,
    async enqueue(event, { source, destination, originalIssueId = null }) {
      const reviewId = githubReviewChangeKey(event);
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(event.repository || "") ||
          !Number.isSafeInteger(event.number) || event.number < 1 ||
          !destination?.ok) throw Error("Unroutable review task");
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const record = {
        version: 1, reviewId, role: "chatgpt-user-review",
        source, repository: event.repository, number: event.number,
        prUrl: event.url, headSha: event.headSha || null,
        revisionUrl: event.commentUrl || null,
        reason: event.event === "issue_comment" ? "revision-report" : event.action,
        projectIds: destination.projectIds,
        ...(UUID.test(originalIssueId || "") ? {originalIssueId} : {}),
        conversationUrl: destination.conversationUrl,
        prompt: buildGithubReviewPrompt(event),
        state: "pending", createdAt: new Date().toISOString(),
      };
      const tmp = file(reviewId) + "." + crypto.randomUUID() + ".tmp";
      try {
        await durableWrite(tmp, record);
        await fs.link(tmp, file(reviewId));
        await syncDirectory();
        return { created: true, record };
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
        return { created: false, record: await get(reviewId) };
      } finally { await fs.rm(tmp, {force:true}); }
    },
    async list({ limit = 20, state = "pending" } = {}) {
      if (!allowed.has(state) || !Number.isInteger(limit) || limit < 1 || limit > 100) throw Error("Invalid inbox query");
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const entries = (await fs.readdir(dir)).filter(name => /^[0-9a-f]{64}\.json$/.test(name));
      const records = [];
      for (const name of entries) {
        const record = await get(name.slice(0, -5));
        if (record && record.state === state) records.push(record);
      }
      records.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return records.slice(0, limit);
    },
    async beginMessageHandoff(reviewId) {
      let started = false;
      const record = await update(reviewId, current => {
        // A crash or timeout has an unknown submission outcome. Never
        // automatically replay that prompt into the same conversation.
        if (current.messageHandoff) return current;
        started = true;
        return { ...current, messageHandoff: {
          state: "attempting", at: new Date().toISOString(),
        } };
      });
      return { started, record };
    },
    async finishMessageHandoff(reviewId, { attempted, error = "" }) {
      return update(reviewId, record => {
        if (record.messageHandoff?.state !== "attempting")
          throw Error("Message handoff not in progress");
        return { ...record, messageHandoff: {
          state: attempted ? "attempted" : "uncertain",
          at: new Date().toISOString(),
          ...(attempted ? {} : { error: String(error).slice(0, 300) }),
        } };
      });
    },
    async beginChallenge(reviewId, issueId) {
      if (!UUID.test(issueId || "")) throw Error("Invalid review issue");
      reviewSessionKey(reviewId);
      const nonce = crypto.randomBytes(32).toString("hex");
      const statement = "Bridge reviewer claim " + reviewId + " " + nonce;
      const issuedAt = Date.now();
      const challenge = { issueId, digest:claimDigest(statement), issuedAt, expiresAt:issuedAt + 600000 };
      const record = await update(reviewId, current => {
        if (current.state !== "pending" || (current.originalIssueId && current.originalIssueId !== issueId))
          throw Error("Review already claimed or original issue mismatch");
        return { ...current, originalIssueId:issueId, claimChallenge:challenge };
      });
      return record ? { statement, expiresAt:new Date(challenge.expiresAt).toISOString() } : null;
    },
    async claimAuthenticated(reviewId, proof) {
      reviewSessionKey(reviewId);
      return update(reviewId, current => {
        if (current.state==="claimed" && current.reviewSession &&
            JSON.stringify(current.reviewSession)===JSON.stringify(proof)) return current;
        const challenge = current.claimChallenge;
        if (current.state !== "pending" || !challenge || Date.now() >= challenge.expiresAt ||
            proof?.challengeDigest !== challenge.digest || proof.scope?.issueId !== challenge.issueId ||
            proof.scope?.issueId !== current.originalIssueId ||
            proof.jobKey !== reviewSessionKey(reviewId) || proof.scope?.agentId !== "chatgpt" ||
            proof.scope?.repositoryId !== current.repository || !current.projectIds.includes(proof.projectId) ||
            (current.headSha && current.headSha !== proof.headSha))
          throw Error("Reviewer admission denied");
        const {claimChallenge, ...rest} = current;
        return {...rest, state:"claimed", reviewer:proof.linearUserId, headSha:proof.headSha,
          claimedAt:new Date().toISOString(), reviewSession:proof};
      });
    },
    async claim(reviewId, reviewer) {
      if (!reviewer || typeof reviewer !== "string" || reviewer.length > 128) throw Error("Missing reviewer");
      return update(reviewId, record => {
        if (record.state !== "pending" || record.claimChallenge) throw Error("Review already claimed or proof required");
        return { ...record, state: "claimed", reviewer, claimedAt: new Date().toISOString() };
      });
    },
    async beginCompletionChallenge(reviewId, body) {
      const digest=outcomeDigest(body);
      reviewSessionKey(reviewId);
      const statement="Bridge reviewer outcome "+reviewId+" "+digest+" "+crypto.randomBytes(32).toString("hex");
      const issuedAt=Date.now();
      const challenge={digest:claimDigest(statement),payloadDigest:digest,issuedAt,expiresAt:issuedAt+600000};
      const record=await update(reviewId,current=>{
        if(current.state!=="claimed" || !current.reviewSession ||
           body.proofCommentId!==current.reviewSession.proofCommentId) throw Error("Review claim proof required");
        return {...current,completionChallenge:challenge};
      });
      return record?{statement,expiresAt:new Date(challenge.expiresAt).toISOString()}:null;
    },
    async finish(reviewId, { status, summary, delivery = null, proofCommentId = null,
        githubReviewId = null, completionProof = null }) {
      if (!["reviewed", "blocked"].includes(status) || typeof summary !== "string" ||
          !summary.trim() || summary.length > 4000) throw Error("Invalid review outcome");
      return update(reviewId, record => {
        if (record.state !== "claimed") throw Error("Review must be claimed first");
        if (record.reviewSession) {
          const challenge=record.completionChallenge;
          if (proofCommentId !== record.reviewSession.proofCommentId || !challenge ||
              Date.now()>=challenge.expiresAt || completionProof?.linearUserId!==record.reviewSession.linearUserId ||
              !UUID.test(completionProof?.commentId||"") || completionProof.commentId===proofCommentId ||
              completionProof.challengeDigest!==challenge.digest || completionProof.payloadDigest!==challenge.payloadDigest ||
              completionProof.payloadDigest!==outcomeDigest({status,summary,githubReviewId}))
            throw Error("Reviewer completion proof required");
        }
        if (status === "reviewed" && (!delivery || !Number.isSafeInteger(delivery.githubReviewId) ||
            delivery.githubReviewedCommit !== record.headSha || !delivery.verifiedAt)) {
          throw Error("Published GitHub review evidence required");
        }
        const {completionChallenge,...rest}=record;
        return { ...rest, ...(completionProof ? {completionProof} : {}), state: status, summary: summary.trim(),
          ...(status === "reviewed" ? { delivery } : {}), reviewedAt: new Date().toISOString() };
      });
    },
  };
}
