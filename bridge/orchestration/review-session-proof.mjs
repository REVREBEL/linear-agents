import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import {resolveGithubReviewDestination} from "../../integrations/github-events.mjs";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
const ID = /^[0-9a-f]{64}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const LIMIT = 256 * 1024;
const deny = () => Object.assign(Error("Reviewer admission denied"), {code:"EREVIEW_ADMISSION_DENIED"});
export const claimDigest = text => crypto.createHash("sha256").update(text).digest("hex");
export const reviewSessionKey = reviewId => {
  if (!ID.test(reviewId || "")) throw deny();
  return "chatgpt-review:" + reviewId;
};

export function reviewOutcome(body = {}) {
  const {status,summary,githubReviewId}=body;
  if (!["reviewed","blocked"].includes(status) || typeof summary !== "string" ||
      !summary.trim() || summary.length > 4000 ||
      (status === "reviewed" && (!Number.isSafeInteger(githubReviewId) || githubReviewId < 1))) throw deny();
  return Object.freeze({status,summary:summary.trim(),githubReviewId:status === "reviewed" ? githubReviewId : null});
}
export const outcomeDigest = body => claimDigest(JSON.stringify(reviewOutcome(body)));

async function boundedJson(response) {
  if (!response?.ok || !response.body?.getReader) throw deny();
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const {value, done} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LIMIT) { await reader.cancel(); throw deny(); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks,size)));
}

/** Verify authenticated human reviewer proof against providers, never caller identity. */
export function createReviewSessionProof({
  linearApiKey, githubToken, reviewerUserId, projectsRoot, linuxProjectsRoot, loadRouting, fetchImpl = fetch,
  now = Date.now,
} = {}) {
  if (!linearApiKey || !githubToken || !UUID.test(reviewerUserId || "") ||
      !path.isAbsolute(projectsRoot || "") || path.resolve(projectsRoot) === "/" ||
      typeof loadRouting !== "function") throw deny();

  async function linear(query, variables) {
    const r = await fetchImpl("https://api.linear.app/graphql", {
      method:"POST", redirect:"error", signal:AbortSignal.timeout(8000),
      headers:{authorization:linearApiKey,"content-type":"application/json"},
      body:JSON.stringify({query, variables}),
    });
    const data = await boundedJson(r);
    if (data.errors?.length || !data.data) throw deny();
    return data.data;
  }

  async function currentHead(record) {
    if (!REPO.test(record.repository || "") || !Number.isSafeInteger(record.number) ||
        record.number < 1 || record.prUrl !== "https://github.com/" + record.repository + "/pull/" + record.number)
      throw deny();
    const r = await fetchImpl("https://api.github.com/repos/" + record.repository + "/pulls/" + record.number, {
      redirect:"error", signal:AbortSignal.timeout(8000),
      headers:{authorization:"Bearer " + githubToken,accept:"application/vnd.github+json",
        "x-github-api-version":"2022-11-28","user-agent":"linearbridge-review-admission"},
    });
    const pr = await boundedJson(r);
    if (pr.number !== record.number || pr.base?.repo?.full_name !== record.repository ||
        pr.state !== "open" || pr.draft !== false || !SHA.test(pr.head?.sha || "") ||
        (record.headSha && record.headSha !== pr.head.sha)) throw deny();
    return pr.head.sha;
  }

  async function resolveIssue(record) {
    if (!REPO.test(record?.repository || "") || !Number.isSafeInteger(record.number) || record.number < 1 ||
        record.prUrl !== "https://github.com/"+record.repository+"/pull/"+record.number) throw deny();
    const data = await linear(
      "query ReviewerOriginalIssue($url:String!){organization{id} attachmentsForURL(url:$url,first:100,includeArchived:true){nodes{url issue{id project{id} team{organization{id}}}} pageInfo{hasNextPage}}}",
      {url:record.prUrl});
    const links=data.attachmentsForURL;
    if (!UUID.test(data.organization?.id || "") || links?.pageInfo?.hasNextPage !== false ||
        !Array.isArray(links.nodes) || links.nodes.length === 0 || links.nodes.length > 100) throw deny();
    const ids=new Set();
    for (const link of links.nodes) {
      if (link.url !== record.prUrl || !UUID.test(link.issue?.id || "") ||
          !UUID.test(link.issue.project?.id || "") ||
          link.issue.team?.organization?.id !== data.organization.id ||
          !record.projectIds?.includes(link.issue.project.id)) throw deny();
      ids.add(link.issue.id);
    }
    if (ids.size !== 1) throw deny();
    const issueId=[...ids][0];
    if (record.originalIssueId && record.originalIssueId !== issueId) throw deny();
    return issueId;
  }

  async function verifyStatement({issueId,commentId,challenge,prefix}) {
    const t=now();
    if (!UUID.test(issueId||"") || !UUID.test(commentId||"") || !ID.test(challenge?.digest||"") ||
        !Number.isFinite(challenge.issuedAt) || !Number.isFinite(challenge.expiresAt) ||
        t < challenge.issuedAt || t >= challenge.expiresAt) throw deny();
    const data=await linear(
      "query ReviewStatement($commentId:String!){comment(id:$commentId){id body user{id} issue{id} createdAt}}",
      {commentId});
    const comment=data.comment,body=comment?.body;
    if (comment?.id !== commentId || comment.issue?.id !== issueId ||
        comment.user?.id !== reviewerUserId || typeof body !== "string" || body.length > 300 ||
        !body.startsWith(prefix) || claimDigest(body)!==challenge.digest ||
        !Number.isFinite(Date.parse(comment.createdAt)) || Date.parse(comment.createdAt)<challenge.issuedAt-5000 ||
        Date.parse(comment.createdAt)>challenge.expiresAt || now()>=challenge.expiresAt) throw deny();
  }

  return Object.freeze({
    reviewerUserId, resolveIssue,
    async verifyCompletion(record, body) {
      const session=record?.reviewSession,challenge=record?.completionChallenge;
      if (record?.state!=="claimed" || session?.linearUserId!==reviewerUserId ||
          body.proofCommentId!==session.proofCommentId || body.completionCommentId===session.proofCommentId ||
          challenge?.payloadDigest!==outcomeDigest(body)) throw deny();
      await verifyStatement({issueId:session.scope.issueId,commentId:body.completionCommentId,
        challenge,prefix:"Bridge reviewer outcome "+record.reviewId+" "+challenge.payloadDigest+" "});
      return Object.freeze({commentId:body.completionCommentId,challengeDigest:challenge.digest,
        payloadDigest:challenge.payloadDigest,linearUserId:reviewerUserId});
    },
    async verify(record, {issueId, commentId} = {}) {
      const session=record?.reviewSession;
      const retry=record?.state==="claimed";
      const challenge = retry ? {issueId:session?.scope?.issueId,digest:session?.challengeDigest,
        issuedAt:session?.claimIssuedAt,expiresAt:session?.claimExpiresAt} : record?.claimChallenge;
      const t = now();
      if (record?.role !== "chatgpt-user-review" || !["pending","claimed"].includes(record.state) ||
          (retry && (session?.linearUserId!==reviewerUserId || session?.proofCommentId!==commentId)) ||
          record.originalIssueId!==issueId ||
          !ID.test(record.reviewId || "") || !UUID.test(issueId || "") ||
          !UUID.test(commentId || "") || challenge?.issueId !== issueId ||
          !ID.test(challenge.digest || "") || !Number.isFinite(challenge.issuedAt) ||
          !Number.isFinite(challenge.expiresAt) || t < challenge.issuedAt || t >= challenge.expiresAt)
        throw deny();
      if (await resolveIssue(record)!==issueId) throw deny();
      const result = await linear(
        "query ReviewerProof($id:String!,$commentId:String!){organization{id} issue(id:$id){id project{id} team{organization{id}} attachments(first:100){nodes{url} pageInfo{hasNextPage}}} comment(id:$commentId){id body user{id} issue{id} createdAt}}",
        {id:issueId,commentId});
      const {organization,issue,comment} = result;
      const body = comment?.body;
      if (!UUID.test(organization?.id || "") || issue?.id !== issueId ||
          issue.team?.organization?.id !== organization.id || !UUID.test(issue.project?.id || "") ||
          !Array.isArray(record.projectIds) || !record.projectIds.includes(issue.project.id) ||
          issue.attachments?.pageInfo?.hasNextPage !== false ||
          !Array.isArray(issue.attachments?.nodes) ||
          !issue.attachments.nodes.some(a => a.url === record.prUrl) ||
          comment?.id !== commentId || comment.issue?.id !== issueId ||
          comment.user?.id !== reviewerUserId || typeof body !== "string" || body.length > 200 ||
          !body.startsWith("Bridge reviewer claim " + record.reviewId + " ") ||
          claimDigest(body) !== challenge.digest ||
          !Number.isFinite(Date.parse(comment.createdAt)) ||
          Date.parse(comment.createdAt) < challenge.issuedAt - 5000 ||
          Date.parse(comment.createdAt) > challenge.expiresAt) throw deny();
      const routing = await loadRouting();
      const project = routing?.projects?.[issue.project.id];
      const mapped = project?.repository || routing?.initiatives?.[project?.initiativeId]?.repository;
      const destination = resolveGithubReviewDestination(routing,record.repository,{inboxOnly:true});
      if (!REPO.test(record.repository || "") || mapped !== record.repository ||
          !destination.ok || !destination.projectIds.includes(issue.project.id)) throw deny();
      const headSha = await currentHead(record);
      if (now() >= challenge.expiresAt) throw deny();
      const root = path.resolve(linuxProjectsRoot || routing.projectsRoot || projectsRoot);
      let repositoryRoot;
      try {
        const realRoot=await fs.realpath(root);
        repositoryRoot=await fs.realpath(path.join(root,record.repository.split("/")[1]));
        if (realRoot==="/" || !repositoryRoot.startsWith(realRoot+path.sep) ||
            !(await fs.stat(path.join(repositoryRoot,".git"))).isDirectory()) throw deny();
      } catch { throw deny(); }
      return Object.freeze({
        version:1, jobKey:reviewSessionKey(record.reviewId), linearUserId:reviewerUserId,
        proofCommentId:commentId, challengeDigest:challenge.digest, claimIssuedAt:challenge.issuedAt,
        claimExpiresAt:challenge.expiresAt, projectId:issue.project.id,
        scope:Object.freeze({tenantId:organization.id, agentId:"chatgpt",
          repositoryId:record.repository, issueId}), repositoryRoot, headSha,
      });
    },
  });
}
