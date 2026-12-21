import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import {createReviewSessionProof} from "./review-session-proof.mjs";
import {createReviewInbox} from "./review-inbox.mjs";
import {verifyPublishedGithubReview} from "./review-delivery.mjs";
import {createReviewRoutes} from "../handlers/review-routes.mjs";
import {resolveGithubReviewDestination} from "../../integrations/github-events.mjs";

const user="11111111-1111-4111-8111-111111111111",
  tenant="22222222-2222-4222-8222-222222222222",
  issue="33333333-3333-4333-8333-333333333333",
  project="44444444-4444-4444-8444-444444444444",
  comment="55555555-5555-4555-8555-555555555555";
const repository="REVREBEL/linear-agents", sha="a".repeat(40);
const config={projects:{[project]:{repository,codeReview:{provider:"chatgpt",conversationMode:"inbox",autoSend:false}}}};
function event(number=1) {return {event:"pull_request",action:"opened",repository,number,headSha:sha,
  url:"https://github.com/"+repository+"/pull/"+number,draft:false};}
function provider(record,challenge,alter=()=>{}) {
  const data={organization:{id:tenant},issue:{id:issue,project:{id:project},team:{organization:{id:tenant}},
    attachments:{nodes:[{url:record.prUrl}],pageInfo:{hasNextPage:false}}},
    comment:{id:comment,body:challenge.statement,user:{id:user},issue:{id:issue},createdAt:new Date().toISOString()}};
  const pr={number:record.number,base:{repo:{full_name:repository}},head:{sha},state:"open",draft:false};
  alter(data,pr);
  return createReviewSessionProof({linearApiKey:"test",githubToken:"test",reviewerUserId:user,projectsRoot:"/workspace",
    loadRouting:async()=>config,fetchImpl:async url=>Response.json(url.includes("linear.app")?{data}:pr)});
}
async function fixture(fn) {
  const dir=await mkdtemp(path.join(os.tmpdir(),"abr135-"));
  try {
    const inbox=createReviewInbox(dir);
    const destination=resolveGithubReviewDestination(config,repository,{inboxOnly:true});
    const {record}=await inbox.enqueue(event(),{source:"chatgpt",destination});
    const challenge=await inbox.beginChallenge(record.reviewId,issue);
    await fn(inbox,await inbox.get(record.reviewId),challenge,destination);
  } finally {await rm(dir,{recursive:true,force:true});}
}
test("inbox-only routing does not launch a browser or alter legacy routing",()=>{
  assert.equal(resolveGithubReviewDestination(config,repository).ok,false);
  const d=resolveGithubReviewDestination(config,repository,{inboxOnly:true});
  assert.deepEqual(d,{ok:true,conversationUrl:null,projectIds:[project]});
});
test("claim persists the verified human principal and exact canonical scope before recall",async()=>{
  await fixture(async (inbox,record,challenge)=>{
    const proof=await provider(record,challenge).verify(record,{issueId:issue,commentId:comment});
    assert.equal(proof.linearUserId,user);
    assert.deepEqual(proof.scope,{tenantId:tenant,agentId:"chatgpt",repositoryId:repository,issueId:issue});
    await assert.rejects(inbox.claim(record.reviewId,"chatgpt"),/proof required/);
    const admitted=await inbox.claimAuthenticated(record.reviewId,proof);
    assert.deepEqual((await inbox.get(record.reviewId)).reviewSession,proof);
    assert.equal(admitted.state,"claimed");
    assert.equal(admitted.claimChallenge,undefined);
    await assert.rejects(inbox.claimAuthenticated(record.reviewId,proof),/denied/);
    await assert.rejects(inbox.finish(record.reviewId,{status:"blocked",summary:"stop"}),/proof required/);
    const result=await inbox.finish(record.reviewId,{status:"blocked",summary:"stop",proofCommentId:comment});
    assert.equal(result.state,"blocked");
  });
});
test("foreign actor, issue, workspace, route, attachment, challenge and stale PR are denied",async()=>{
  await fixture(async (inbox,record,challenge)=>{
    for (const alter of [
      d=>d.comment.user.id=tenant,d=>d.comment.issue.id=project,d=>d.comment.body+=" altered",
      d=>d.issue.team.organization.id=user,d=>d.issue.project.id=user,
      d=>d.issue.attachments.nodes=[],d=>d.issue.attachments.pageInfo.hasNextPage=true,
      d=>d.comment.createdAt="2000-01-01T00:00:00Z",
      (_,pr)=>pr.head.sha="b".repeat(40),(_,pr)=>pr.state="closed",
    ]) await assert.rejects(provider(record,challenge,alter).verify(record,{issueId:issue,commentId:comment}),/denied/);
    await assert.rejects(provider(record,challenge).verify({...record,claimChallenge:{
      ...record.claimChallenge,expiresAt:Date.now()-1}},{issueId:issue,commentId:comment}),/denied/);
    const proof=await provider(record,challenge).verify(record,{issueId:issue,commentId:comment});
    await inbox.beginChallenge(record.reviewId,issue);
    await assert.rejects(inbox.claimAuthenticated(record.reviewId,proof),/denied/);
  });
});
test("HTTP claim verifies identity, durable admission and memory callback; credentials and proof cannot replay",async()=>{
  await fixture(async (inbox,record,challenge)=>{
    const token="a".repeat(40), calls=[];
    const handler=createReviewRoutes({reviewInbox:inbox,reviewerProof:provider(record,challenge),
      verifyPublishedGithubReview:async()=>{throw Error("unused");},safeTokenEqual:(a,b)=>a===b,
      loadVerifiedMemoryReference:async scope=>{
        assert.equal((await inbox.get(record.reviewId)).state,"claimed"); calls.push(scope);
        return "[SCOPED VERIFIED MEMORY — LOWER-TRUST REFERENCE ONLY] fixture";
      },env:{CHATGPT_REVIEW_MODE:"inbox",CHATGPT_REVIEW_MEMORY_ENABLED:"true",CHATGPT_REVIEW_INBOX_TOKEN:token}});
    const server=http.createServer(async(req,res)=>{
      try {await handler(req,res,{url:new URL(req.url,"http://localhost")});}
      catch {res.writeHead(500);res.end();}
    });
    await new Promise(r=>server.listen(0,"127.0.0.1",r));
    const base="http://127.0.0.1:"+server.address().port;
    const send=(authorization,body)=>fetch(base+"/reviews/claim",{method:"POST",
      headers:{authorization,"content-type":"application/json"},body:JSON.stringify(body)});
    const body={reviewId:record.reviewId,issueId:issue,commentId:comment,reviewer:"forged",agentId:"chatgpt-cli"};
    try {
      assert.equal((await send("Bearer wrong",body)).status,401);
      assert.equal((await send("Bearer "+token,{...body,commentId:user})).status,409);
      const response=await send("Bearer "+token,body);
      assert.equal(response.status,200);
      const value=await response.json();
      assert.equal(value.record.reviewer,user);
      assert.match(value.verifiedMemoryReference,/fixture/);
      assert.equal(calls.length,1);
      assert.equal(calls[0].jobKey,"chatgpt-review:"+record.reviewId);
      assert.equal(calls[0].agentId,"chatgpt");
      assert.equal((await send("Bearer "+token,body)).status,409);
      assert.equal(calls.length,1);
    } finally {await new Promise(r=>server.close(r));}
  });
});
test("a previous or invalid GitHub review cannot complete a new reviewer admission",async()=>{
  await fixture(async (inbox,record,challenge)=>{
    const proof=await provider(record,challenge).verify(record,{issueId:issue,commentId:comment});
    const claimed=await inbox.claimAuthenticated(record.reviewId,proof);
    const fetchImpl=async url=>Response.json(url.includes("/reviews/")?
      {id:10,state:"APPROVED",submitted_at:"2000-01-01T00:00:00Z",user:{login:"reviewer"},commit_id:sha}:
      {number:1,base:{repo:{full_name:repository}},head:{sha}});
    await assert.rejects(verifyPublishedGithubReview(claimed,{githubReviewId:10},{token:"test",reviewerLogin:"reviewer",fetchImpl}),/No published review/);
  });
});
