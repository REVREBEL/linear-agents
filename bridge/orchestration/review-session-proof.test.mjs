import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm,mkdir,symlink,realpath} from "node:fs/promises";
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
  comment="55555555-5555-4555-8555-555555555555",
  outcomeComment="66666666-6666-4666-8666-666666666666";
const repository="REVREBEL/linear-agents", sha="a".repeat(40);
const config={projects:{[project]:{repository,codeReview:{provider:"chatgpt",conversationMode:"inbox",autoSend:false}}}};
function event(number=1) {return {event:"pull_request",action:"opened",repository,number,headSha:sha,
  url:"https://github.com/"+repository+"/pull/"+number,draft:false};}
let fixtureRoot;
function provider(record,challenge,alter=()=>{},options={}) {
  const data={organization:{id:tenant},issue:{id:issue,project:{id:project},team:{organization:{id:tenant}},
    attachments:{nodes:[{url:record.prUrl}],pageInfo:{hasNextPage:false}}},
    comment:{id:comment,body:challenge.statement,user:{id:user},issue:{id:issue},createdAt:new Date().toISOString()}};
  const pr={number:record.number,base:{repo:{full_name:repository}},head:{sha},state:"open",draft:false};
  const links={nodes:[{url:record.prUrl,issue:structuredClone(data.issue)}],pageInfo:{hasNextPage:false}};
  alter(data,pr,links);
  return createReviewSessionProof({linearApiKey:"test",githubToken:"test",reviewerUserId:user,projectsRoot:fixtureRoot,
    loadRouting:async()=>({...config,projectsRoot:options.configRoot || fixtureRoot}),
    ...options,fetchImpl:async (url,options)=>{
      if(!url.includes("linear.app")) {assert.match(url,new RegExp("/pulls/"+record.number+"$"));return Response.json(pr);}
      const {query,variables}=JSON.parse(options.body);
      if(query.includes("ReviewerOriginalIssue")){
        assert.deepEqual(variables,{url:record.prUrl});
        return Response.json({data:{organization:data.organization,attachmentsForURL:links}});
      }
      if(query.includes("ReviewStatement")){
        assert.equal(variables.commentId,data.comment.id);
        return Response.json({data:{comment:data.comment}});
      }
      assert.match(query,/ReviewerProof/);
      assert.deepEqual(variables,{id:issue,commentId:comment});
      return Response.json({data});
    }});
}
async function fixture(fn) {
  const dir=await mkdtemp(path.join(os.tmpdir(),"abr135-"));
  try {
    fixtureRoot=path.join(dir,"projects");
    await mkdir(path.join(fixtureRoot,"linear-agents",".git"),{recursive:true});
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
  const old={projects:{legacy:{repository,codeReview:{provider:"chatgpt",conversationMode:"reuse-existing",
    autoSend:true,conversationUrl:"https://chatgpt.com/g/g-p-example/c/review"}}}};
  assert.equal(resolveGithubReviewDestination(old,repository,{inboxOnly:true}).ok,false);
  assert.equal(resolveGithubReviewDestination(old,repository,{allowInbox:true}).ok,true);
});
test("claim persists the verified human principal and exact canonical scope before recall",async()=>{
  await fixture(async (inbox,record,challenge)=>{
    const proof=await provider(record,challenge).verify(record,{issueId:issue,commentId:comment});
    assert.equal(proof.linearUserId,user);
    assert.equal(proof.repositoryRoot,await realpath(path.join(fixtureRoot,"linear-agents")));
    assert.deepEqual(proof.scope,{tenantId:tenant,agentId:"chatgpt",repositoryId:repository,issueId:issue});
    await assert.rejects(inbox.claim(record.reviewId,"chatgpt"),/proof required/);
    const admitted=await inbox.claimAuthenticated(record.reviewId,proof);
    assert.deepEqual((await inbox.get(record.reviewId)).reviewSession,proof);
    assert.equal(admitted.state,"claimed");
    assert.equal(admitted.claimChallenge,undefined);
    assert.deepEqual(await inbox.claimAuthenticated(record.reviewId,proof),admitted);
    await assert.rejects(inbox.finish(record.reviewId,{status:"blocked",summary:"stop",proofCommentId:comment}),/proof required/);
    const body={status:"blocked",summary:"stop",proofCommentId:comment,completionCommentId:outcomeComment};
    const completion=await inbox.beginCompletionChallenge(record.reviewId,body);
    const current=await inbox.get(record.reviewId);
    const verifier=provider(current,completion,d=>{d.comment.id=outcomeComment;});
    const completionProof=await verifier.verifyCompletion(current,body);
    await assert.rejects(inbox.finish(record.reviewId,{...body,summary:"tampered",completionProof}),/proof required/);
    const result=await inbox.finish(record.reviewId,{...body,completionProof});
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
      (_,__,links)=>links.nodes.push({...links.nodes[0],issue:{...links.nodes[0].issue,id:user}}),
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
      const retry=await send("Bearer "+token,body);
      assert.equal(retry.status,200);
      assert.equal((await retry.json()).record.reviewSession.jobKey,calls[0].jobKey);
      assert.equal(calls.length,2);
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
    const sameSecond=async url=>Response.json(url.includes("/reviews/")?
      {id:10,state:"APPROVED",submitted_at:"2026-01-01T00:00:00Z",user:{login:"reviewer"},commit_id:sha}:
      {number:1,base:{repo:{full_name:repository}},head:{sha}});
    await assert.rejects(verifyPublishedGithubReview({...claimed,claimedAt:"2026-01-01T00:00:00.500Z"},
      {githubReviewId:10},{token:"test",reviewerLogin:"reviewer",fetchImpl:sameSecond}),/No published review/);
  });
});

test("completion requires a fresh exact-outcome Linear comment from the admitted human",async()=>{
  await fixture(async(inbox,record,challenge)=>{
    const proof=await provider(record,challenge).verify(record,{issueId:issue,commentId:comment});
    await inbox.claimAuthenticated(record.reviewId,proof);
    const body={status:"blocked",summary:"stop",proofCommentId:comment,completionCommentId:outcomeComment};
    const statement=await inbox.beginCompletionChallenge(record.reviewId,body);
    const current=await inbox.get(record.reviewId);
    for(const alter of [
      d=>{d.comment.id=outcomeComment;d.comment.user.id=tenant;},
      d=>{d.comment.id=outcomeComment;d.comment.body+="altered";},
    ]) await assert.rejects(provider(current,statement,alter).verifyCompletion(current,body),/denied/);
    const verifier=provider(current,statement,d=>{d.comment.id=outcomeComment;});
    await assert.rejects(verifier.verifyCompletion(current,{...body,summary:"different"}),/denied/);
    await assert.rejects(verifier.verifyCompletion(current,{...body,completionCommentId:comment}),/denied/);
    assert.equal((await verifier.verifyCompletion(current,body)).linearUserId,user);
  });
});

test("canonical reviewer checkout follows routing precedence and rejects an escape",async()=>{
  await fixture(async(inbox,record,challenge)=>{
    const alternate=path.join(path.dirname(fixtureRoot),"alternate");
    await mkdir(path.join(alternate,"linear-agents",".git"),{recursive:true});
    const alias=path.join(path.dirname(fixtureRoot),"alias");
    await symlink(alternate,alias);
    const proof=await provider(record,challenge,()=>{},{configRoot:alias}).verify(record,{issueId:issue,commentId:comment});
    assert.equal(proof.repositoryRoot,await realpath(path.join(alternate,"linear-agents")));
    const override=await provider(record,challenge,()=>{},{configRoot:alias,linuxProjectsRoot:fixtureRoot})
      .verify(record,{issueId:issue,commentId:comment});
    assert.equal(override.repositoryRoot,await realpath(path.join(fixtureRoot,"linear-agents")));
    const escape=path.join(path.dirname(fixtureRoot),"escape");
    await mkdir(escape);
    await symlink(path.join(alternate,"linear-agents"),path.join(escape,"linear-agents"));
    await assert.rejects(provider(record,challenge,()=>{},{configRoot:escape}).verify(record,{issueId:issue,commentId:comment}),/denied/);
  });
});
