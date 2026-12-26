import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {admittedCanonicalJob,admittedCanonicalReceiver} from "./admitted-canonical-job.mjs";
const root="/opt/services/agent-bridge";
const ledgerRoot="/opt/state/services/agent-bridge/linear-agent-bridge/linear-jobs/job-state";
const key="qwen:delivery-test",issue="ABR-59";
const record={jobKey:key,trustedJob:{jobId:"delivery-test",scope:{
  tenantId:"tenant",agentId:"qwen",repositoryId:"REVREBEL/linear-agents",issueId:issue}}};
const config={ledgerRoot,repositories:{[root]:"REVREBEL/linear-agents"}};
const dir=ledgerRoot+"/"+createHash("sha256").update(key).digest("hex")+"/state.json";
const task=root+"/.linear-agent/projects/demo/inbox/delivery-test.json";
const state={key,agent:"qwen",deliveryId:"delivery-test",jobId:"delivery-test",
  state:"completed",issueId:issue,repositoryRoot:root,taskFile:task,agentSessionId:"session"};
const payload={organizationId:"tenant",issueId:issue,agentSessionId:"session"};
function fixture(l=state,p=payload){
  return {read:async filename=>{
    assert.ok([dir,task].includes(filename));
    return structuredClone(filename===dir?l:p);
  }};
}
test("exact canonical admission and scoped task are required",async()=>{
  assert.equal(await admittedCanonicalJob(config,record,fixture()),true);
  for(const change of [
    x=>x.key="not-original",x=>x.agent="other",x=>x.jobId="forged",
    x=>x.state="failed",x=>x.issueId="ABR-60",
    x=>x.repositoryRoot="/tmp/unmapped",x=>x.deliveryId="other",
    x=>x.taskFile="/etc/passwd",x=>x.taskFile=root+"/.linear-agent/projects/x/../evil.json",
  ]){
    const l=structuredClone(state);change(l);
    assert.equal(await admittedCanonicalJob(config,record,fixture(l)),false);
  }
  for(const change of [x=>x.organizationId="foreign",x=>x.issueId="ABR-60",
    x=>x.agentSessionId="wrong"]){
    const p=structuredClone(payload);change(p);
    assert.equal(await admittedCanonicalJob(config,record,fixture(state,p)),false);
  }
  assert.equal(await admittedCanonicalJob({...config,ledgerRoot:"/tmp"},record,fixture()),false);
});

test("human reviewer source requires exact root-pinned principal, reviewed head and verified delivery",async()=>{
  const user="11111111-1111-4111-8111-111111111111",project="22222222-2222-4222-8222-222222222222",
    rid="a".repeat(64),key="chatgpt-review:"+rid,sha="b".repeat(40);
  const scope={...record.trustedJob.scope,agentId:"chatgpt"};
  const pin={jobKey:key,trustedJob:{jobId:rid,scope,prNumber:9,headSha:sha}};
  const c={...config,reviewer:{linearUserId:user,githubLogin:"reviewer"}};
  const time=new Date().toISOString();
  const source={role:"chatgpt-user-review",reviewId:rid,state:"reviewed",repository:scope.repositoryId,
    reviewer:user,originalIssueId:scope.issueId,summary:"verified",number:9,prUrl:"https://github.com/"+scope.repositoryId+"/pull/9",headSha:sha,
    claimedAt:time,projectIds:[project],reviewSession:{version:1,jobKey:key,linearUserId:user,
      proofCommentId:project,challengeDigest:"c".repeat(64),projectId:project,scope,repositoryRoot:root,headSha:sha},
    delivery:{githubReviewedCommit:sha,githubReviewer:"reviewer",githubReviewId:8,
      verifiedAt:time,githubSubmittedAt:time},
    completionProof:{linearUserId:user,commentId:user,challengeDigest:"d".repeat(64),
      payloadDigest:createHash("sha256").update(JSON.stringify({status:"reviewed",summary:"verified",githubReviewId:8})).digest("hex")}};
  const read=async filename=>{
    assert.equal(filename,ledgerRoot.replace(/job-state$/,"github-events/review-inbox/")+rid+".json");
    return structuredClone(source);
  };
  assert.equal(await admittedCanonicalJob(c,pin,{read}),true);
  assert.equal(await admittedCanonicalReceiver(c,key,root,{read}),null);
  const claimed={...source,state:"claimed"};
  assert.deepEqual(await admittedCanonicalReceiver(c,key,root,{read:async()=>claimed}),scope);
  assert.equal(await admittedCanonicalJob(c,pin,{read:async()=>claimed}),false);
  assert.equal(await admittedCanonicalReceiver(c,key,root,{read:async()=>({
    ...claimed,claimedAt:"2000-01-01T00:00:00Z"})}),null);
  assert.equal(await admittedCanonicalReceiver(c,key,root,{read:async()=>({
    ...claimed,reviewer:"foreign"})}),null);
  assert.equal(await admittedCanonicalJob(config,pin,{read}),false);
  assert.equal(await admittedCanonicalReceiver(config,key,root,{read}),null);
  for(const mutate of [
    x=>x.state="claimed",x=>x.reviewSession.scope.issueId="foreign",x=>x.reviewer="foreign",
    x=>x.reviewSession.linearUserId="foreign",x=>x.delivery.githubReviewer="other",x=>x.originalIssueId="foreign",x=>x.completionProof.payloadDigest="e".repeat(64),
    x=>x.delivery.githubSubmittedAt="2000-01-01T00:00:00Z",x=>x.headSha="d".repeat(40),
  ]){
    const changed=structuredClone(source); mutate(changed);
    assert.equal(await admittedCanonicalJob(c,pin,{read:async()=>changed}),false);
  }
});


test("receiver recall scope is derived from canonical task and ledger without source pin",async()=>{
  const receiverKey="gemini:fresh-delivery";
  const receiverState={...state,key:receiverKey,agent:"gemini",deliveryId:"fresh-delivery",
    jobId:"fresh-delivery",issueId:"ABR-371",state:"running"};
  const receiverTask={organizationId:"tenant",issueId:"ABR-371",agentSessionId:"session"};
  const receiverDir=ledgerRoot+"/"+createHash("sha256").update(receiverKey).digest("hex")+"/state.json";
  const read=async filename=>{
    if(filename===receiverDir)return structuredClone(receiverState);
    if(filename===task)return structuredClone(receiverTask);
    throw Error("unexpected path");
  };
  assert.deepEqual(await admittedCanonicalReceiver(config,receiverKey,root,{read}),{
    tenantId:"tenant",agentId:"gemini",repositoryId:"REVREBEL/linear-agents",issueId:"ABR-371"});
  assert.equal(await admittedCanonicalReceiver(config,receiverKey,"/tmp/foreign",{read}),null);
  for(const change of [x=>x.agent="forged",x=>x.issueId="ABR-60",x=>x.state="failed",
    x=>x.repositoryRoot="/tmp/foreign",x=>x.deliveryId="forged"]){
    const changed=structuredClone(receiverState);change(changed);
    assert.equal(await admittedCanonicalReceiver(config,receiverKey,root,{read:async f=>
      f===receiverDir?changed:receiverTask}),null);
  }
});

test("Mock source must match its exact protected runtime envelope and session",async()=>{
  const id="a".repeat(64),key="mock:"+id,session="539c1b56-0f21-442a-8252-e648c3a0cc90";
  const pin={jobKey:key,trustedJob:{jobId:id,scope:{...record.trustedJob.scope,agentId:"mock"}}};
  const filename=ledgerRoot.replace(/job-state$/,"mock/")+id+".json";
  const l={...state,key,agent:"mock",deliveryId:id,jobId:id,taskFile:filename,state:"awaiting_external",agentSessionId:session};
  const p={...payload,agentSessionId:session};
  const check=(ledger=l,task=p)=>admittedCanonicalJob(config,pin,{read:async f=>f.endsWith("/state.json")?ledger:f===filename?task:null});
  assert.equal(await check(),true);
  for(const patch of [{taskFile:task},{taskFile:filename.replace(id,"b".repeat(64))},{deliveryId:"../bad"},{agentSessionId:null},{repositoryRoot:"/tmp/unknown"}])assert.equal(await check({...l,...patch}),false);
  for(const patch of [{agentSessionId:null},{agentSessionId:"foreign"},{issueId:"foreign"},{organizationId:"foreign"}])assert.equal(await check(l,{...p,...patch}),false);
});
