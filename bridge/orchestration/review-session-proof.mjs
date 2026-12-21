import crypto from "node:crypto";
import path from "node:path";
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
  linearApiKey, githubToken, reviewerUserId, projectsRoot, loadRouting, fetchImpl = fetch,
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

  return Object.freeze({
    reviewerUserId,
    async verify(record, {issueId, commentId} = {}) {
      const challenge = record?.claimChallenge;
      const t = now();
      if (record?.role !== "chatgpt-user-review" || record.state !== "pending" ||
          !ID.test(record.reviewId || "") || !UUID.test(issueId || "") ||
          !UUID.test(commentId || "") || challenge?.issueId !== issueId ||
          !ID.test(challenge.digest || "") || !Number.isFinite(challenge.issuedAt) ||
          !Number.isFinite(challenge.expiresAt) || t < challenge.issuedAt || t >= challenge.expiresAt)
        throw deny();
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
      const repositoryRoot = path.resolve(projectsRoot, record.repository.split("/")[1]);
      if (!repositoryRoot.startsWith(path.resolve(projectsRoot) + path.sep)) throw deny();
      return Object.freeze({
        version:1, jobKey:reviewSessionKey(record.reviewId), linearUserId:reviewerUserId,
        proofCommentId:commentId, challengeDigest:challenge.digest, projectId:issue.project.id,
        scope:Object.freeze({tenantId:organization.id, agentId:"chatgpt",
          repositoryId:record.repository, issueId}), repositoryRoot, headSha,
      });
    },
  });
}
