import { readBody, sendJson } from "../server/http-helpers.mjs";

/**
 * A dedicated handler for the human ChatGPT review inbox. All non-review
 * requests fall through to the existing main bridge router.
 */
export function createReviewRoutes({ reviewInbox, verifyPublishedGithubReview, safeTokenEqual, reviewerProof = null, loadVerifiedMemoryReference = null, logger = console, env = process.env }) {
  async function handleReview(request, response, url) {
      if (env.CHATGPT_REVIEW_MODE !== "inbox") {
        return sendJson(response, 404, { ok: false, error: "Review inbox disabled" });
      }
      const expected = env.CHATGPT_REVIEW_INBOX_TOKEN || "";
      const supplied = request.headers.authorization?.startsWith("Bearer ")
        ? request.headers.authorization.slice(7) : "";
      if (expected.length < 32 || !safeTokenEqual(supplied, expected)) {
        return sendJson(response, 401, { ok: false, error: "Unauthorized review consumer" });
      }
      if (request.method === "GET" && url.pathname === "/reviews/pending") {
        return sendJson(response, 200, { ok: true,
          reviews: await reviewInbox.list({ limit: 20 }) });
      }
      const requireProof = env.CHATGPT_REVIEW_MEMORY_ENABLED === "true";
      if (requireProof && (!reviewerProof || typeof loadVerifiedMemoryReference !== "function")) {
        return sendJson(response, 503, {ok:false,error:"Authenticated reviewer memory unavailable"});
      }
      if (requireProof && request.method === "POST" && url.pathname === "/reviews/challenge") {
        try {
          const body = JSON.parse(await readBody(request));
          const pending=await reviewInbox.get(body.reviewId);
          if(!pending) return sendJson(response,404,{ok:false,error:"Review task not found"});
          const originalIssueId=await reviewerProof.resolveIssue(pending);
          if(body.issueId!==originalIssueId) return sendJson(response,409,{ok:false,error:"Original review issue mismatch"});
          const challenge = await reviewInbox.beginChallenge(body.reviewId, originalIssueId);
          return sendJson(response, challenge ? 200 : 404, {ok:!!challenge,challenge});
        } catch { return sendJson(response, 409, {ok:false,error:"Review challenge denied"}); }
      }
      if (request.method === "POST" && url.pathname === "/reviews/claim") {
        const body = JSON.parse(await readBody(request));
        if (requireProof) {
          let record;
          try {
            const pending = await reviewInbox.get(body.reviewId);
            if (!pending) return sendJson(response, 404, {ok:false,error:"Review task not found"});
            const proof = await reviewerProof.verify(pending, {issueId:body.issueId,commentId:body.commentId});
            record = await reviewInbox.claimAuthenticated(body.reviewId, proof);
          } catch { return sendJson(response, 409, {ok:false,error:"Authenticated review claim denied"}); }
          // The durable claim precedes root IPC. Memory is a lower-trust
          // reference only, and an unavailable authority must not undo admission.
          const scope = record.reviewSession.scope;
          let reference = null;
          try { reference = await loadVerifiedMemoryReference({
            tenantId:scope.tenantId, agentId:scope.agentId, issueId:scope.issueId,
            repositoryRoot:record.reviewSession.repositoryRoot, jobKey:record.reviewSession.jobKey,
          }) || null; } catch { logger.warn?.("[verified memory] reviewer-recall-unavailable"); }
          return sendJson(response, 200, {ok:true,record,verifiedMemoryReference:reference});
        }
        const record = await reviewInbox.claim(body.reviewId, body.reviewer);
        return sendJson(response, record ? 200 : 404, { ok: Boolean(record), record });
      }
      if (requireProof && request.method==="POST" && url.pathname==="/reviews/completion-challenge") {
        try {
          const body=JSON.parse(await readBody(request));
          const challenge=await reviewInbox.beginCompletionChallenge(body.reviewId,body);
          return sendJson(response,challenge?200:404,{ok:!!challenge,challenge});
        } catch {return sendJson(response,409,{ok:false,error:"Reviewer completion challenge denied"});}
      }
      if (request.method === "POST" && url.pathname === "/reviews/complete") {
        const body = JSON.parse(await readBody(request));
        const existing = await reviewInbox.get(body.reviewId);
        if (!existing) return sendJson(response, 404, { ok: false, error: "Review task not found" });
        if (requireProof && (!existing.reviewSession ||
          existing.reviewSession.linearUserId !== reviewerProof.reviewerUserId ||
          body.proofCommentId !== existing.reviewSession.proofCommentId)) {
          return sendJson(response, 403, {ok:false,error:"Reviewer session proof required"});
        }
        let completionProof=null;
        if(requireProof){
          try {completionProof=await reviewerProof.verifyCompletion(existing,body);}
          catch {return sendJson(response,403,{ok:false,error:"Authenticated reviewer completion denied"});}
        }
        let delivery = null;
        if (body.status === "reviewed") {
          // Only a published GitHub review by the configured identity counts.
          if (existing.state !== "claimed") {
            return sendJson(response, 409, { ok: false, error: "Review must be claimed first" });
          }
          try {
            delivery = await verifyPublishedGithubReview(existing, body, {
              token: env.CHATGPT_REVIEW_GITHUB_TOKEN,
              reviewerLogin: env.CHATGPT_REVIEW_GITHUB_LOGIN,
            });
          } catch (error) {
            return sendJson(response, 409, { ok: false, error: error.message });
          }
        }
        const record = await reviewInbox.finish(body.reviewId, { ...body, delivery, completionProof });
        return sendJson(response, record ? 200 : 404, { ok: Boolean(record), record });
      }
      return sendJson(response, 405, { ok: false, error: "Unsupported review operation" });
    
  }

  return async function handleReviewRoute(request, response, { url }) {
    if (!url.pathname.startsWith("/reviews/")) return false;
    await handleReview(request, response, url);
    return true;
  };
}
