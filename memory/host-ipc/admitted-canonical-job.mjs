/** Read-only cross-check: a root pin is not itself an admitted Bridge job. */
import fs from "node:fs/promises";
import path from "node:path";
import {createHash} from "node:crypto";

const LEDGER="/opt/state/services/agent-bridge/linear-agent-bridge/linear-jobs/job-state";
const STATES=new Set(["queued","launching","running","waiting_quota",
  "awaiting_external","completed"]);
async function jsonFile(filename){
  const h=await fs.open(filename,fs.constants.O_RDONLY|
    fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try{
    const st=await h.stat();
    if(!st.isFile()||st.size<2||st.size>131072)return null;
    return JSON.parse(await h.readFile("utf8"));
  }finally{await h.close();}
}

const REVIEW_KEY=/^chatgpt-review:([0-9a-f]{64})$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA=/^[0-9a-f]{40}$/;
const DIGEST=/^[0-9a-f]{64}$/;
async function admittedReview(config,job,key,read){
  const match=REVIEW_KEY.exec(key), principal=config.reviewer;
  if(!match||!principal||job.jobId!==match[1])return false;
  const record=await read(path.join(path.dirname(LEDGER),"github-events","review-inbox",match[1]+".json"));
  const session=record?.reviewSession,scope=job.scope,delivery=record?.delivery,outcome=record?.completionProof;
  const digest=createHash("sha256").update(JSON.stringify({status:"reviewed",summary:record?.summary,
    githubReviewId:delivery?.githubReviewId})).digest("hex");
  return !!session&&record.role==="chatgpt-user-review"&&record.reviewId===match[1]&&
    record.state==="reviewed"&&record.repository===scope.repositoryId&&record.originalIssueId===scope.issueId&&record.reviewer===principal.linearUserId&&
    session.version===1&&session.jobKey===key&&session.linearUserId===principal.linearUserId&&
    Object.keys(session.scope||{}).length===4&&Object.keys(scope).every(k=>session.scope?.[k]===scope[k])&&
    UUID.test(session.proofCommentId||"")&&DIGEST.test(session.challengeDigest||"")&&UUID.test(session.projectId||"")&&
    Array.isArray(record.projectIds)&&record.projectIds.includes(session.projectId)&&
    config.repositories[session.repositoryRoot]===scope.repositoryId&&
    SHA.test(record.headSha||"")&&session.headSha===record.headSha&&
    Number.isSafeInteger(record.number)&&record.number>0&&
    record.prUrl==="https://github.com/"+scope.repositoryId+"/pull/"+record.number&&
    job.prNumber===record.number&&job.headSha===record.headSha&&
    delivery?.githubReviewedCommit===record.headSha&&
    typeof delivery.githubReviewer==="string"&&delivery.githubReviewer.toLowerCase()===principal.githubLogin?.toLowerCase()&&
    Number.isSafeInteger(delivery.githubReviewId)&&delivery.githubReviewId>0&&
    !!delivery.verifiedAt&&outcome?.linearUserId===principal.linearUserId&&
    UUID.test(outcome.commentId||"")&&outcome.commentId!==session.proofCommentId&&
    DIGEST.test(outcome.challengeDigest||"")&&outcome.payloadDigest===digest&&Number.isFinite(Date.parse(record.claimedAt))&&
    Date.parse(delivery.githubSubmittedAt)>=Date.parse(record.claimedAt);
}

async function admittedReviewReceiver(config,key,scope,record){
  const match=REVIEW_KEY.exec(key),principal=config.reviewer,session=record?.reviewSession;
  if(!match||!principal||scope?.agentId!=="chatgpt"||!session)return false;
  const claimedAt=Date.parse(record.claimedAt),age=Date.now()-claimedAt;
  return record.role==="chatgpt-user-review"&&record.reviewId===match[1]&&
    record.repository===scope.repositoryId&&record.originalIssueId===scope.issueId&&
    record.reviewer===principal.linearUserId&&record.state==="claimed"&&
    Number.isFinite(claimedAt)&&age>=0&&age<=900000&&
    session.version===1&&session.jobKey===key&&session.scope===record.reviewSession.scope&&
    session.linearUserId===principal.linearUserId&&UUID.test(session.proofCommentId||"")&&
    DIGEST.test(session.challengeDigest||"")&&UUID.test(session.projectId||"")&&
    Array.isArray(record.projectIds)&&record.projectIds.includes(session.projectId)&&
    config.repositories?.[session.repositoryRoot]===scope.repositoryId&&
    SHA.test(record.headSha||"")&&session.headSha===record.headSha&&
    Number.isSafeInteger(record.number)&&record.number>0&&
    record.prUrl==="https://github.com/"+scope.repositoryId+"/pull/"+record.number;
}

export async function admittedCanonicalJob(config,record,{read=jsonFile}={}){
  try{
    if(config?.ledgerRoot!==LEDGER)return false;
    const job=record.trustedJob,key=record.jobKey,scope=job.scope;
    if(typeof key!=="string"||!key||key.length>256)return false;
    if(scope.agentId==="chatgpt")return await admittedReview(config,job,key,read);
    const allowedRoot=Object.entries(config.repositories).filter(([,repo])=>
      repo===scope.repositoryId).map(([root])=>root);
    if(!allowedRoot.length)return false;
    const dirname=createHash("sha256").update(key).digest("hex");
    const ledger=await read(path.join(LEDGER,dirname,"state.json"));
    if(!ledger||ledger.key!==key||ledger.agent!==scope.agentId||
       ledger.jobId!==job.jobId||ledger.issueId!==scope.issueId||
       !STATES.has(ledger.state)||!allowedRoot.includes(ledger.repositoryRoot)||
       key!==ledger.agent+":"+ledger.deliveryId)return false;
    const filename=ledger.taskFile,root=ledger.repositoryRoot;
    if(scope.agentId==="mock"){
      if(!DIGEST.test(ledger.deliveryId)||ledger.jobId!==ledger.deliveryId||
         filename!==path.join(path.dirname(LEDGER),"mock",ledger.deliveryId+".json")||
         !UUID.test(ledger.agentSessionId||""))return false;
    }else if(typeof filename!=="string"||!filename.startsWith(root+"/.linear-agent/projects/")||
       !filename.endsWith(".json")||filename.includes("/../")||
       path.normalize(filename)!==filename)return false;
    const task=await read(filename),issue=task?.issueMetadata||{};
    return !!task&&task.organizationId===scope.tenantId&&
      (task.issueId||issue.id)===scope.issueId&&
      (scope.agentId==="mock"?task.agentSessionId===ledger.agentSessionId:
        (task.agentSessionId==null||task.agentSessionId===ledger.agentSessionId));
  }catch{return false;}
}


/** Derive a fresh recall receiver directly from the canonical Bridge ledger.
 * Unlike admittedCanonicalJob, this does not require a historical source pin. */
export async function admittedCanonicalReceiver(config,key,repositoryRoot,{read=jsonFile}={}){
  try{
    if(config?.ledgerRoot!==LEDGER||typeof key!=="string"||!key||key.length>256||
       typeof repositoryRoot!=="string"||config.repositories?.[repositoryRoot]===undefined)return null;
    const repositoryId=config.repositories[repositoryRoot];
    if(key.startsWith("chatgpt-review:")){
      const match=REVIEW_KEY.exec(key);
      if(!match)return null;
      const filename=path.join(path.dirname(LEDGER),"github-events","review-inbox",match[1]+".json");
      const record=await read(filename),session=record?.reviewSession,scope=session?.scope;
      if(!scope||session.repositoryRoot!==repositoryRoot||scope.repositoryId!==repositoryId||
         !await admittedReviewReceiver(config,key,scope,record))return null;
      return structuredClone(scope);
    }
    const dirname=createHash("sha256").update(key).digest("hex");
    const ledger=await read(path.join(LEDGER,dirname,"state.json"));
    if(!ledger||ledger.key!==key||ledger.repositoryRoot!==repositoryRoot||
       !STATES.has(ledger.state)||typeof ledger.agent!=="string"||
       typeof ledger.issueId!=="string"||typeof ledger.jobId!=="string"||!ledger.jobId||
       key!==ledger.agent+":"+ledger.deliveryId)return null;
    const filename=ledger.taskFile;
    if(typeof filename!=="string"||!filename.startsWith(repositoryRoot+"/.linear-agent/projects/")||
       !filename.endsWith(".json")||filename.includes("/../")||path.normalize(filename)!==filename)return null;
    const task=await read(filename),issue=task?.issueMetadata||{};
    if(!task||typeof task.organizationId!=="string"||!task.organizationId||
       (task.issueId||issue.id)!==ledger.issueId||
       (task.agentSessionId!=null&&task.agentSessionId!==ledger.agentSessionId))return null;
    return {tenantId:task.organizationId,agentId:ledger.agent,
      repositoryId,issueId:ledger.issueId};
  }catch{return null;}
}
