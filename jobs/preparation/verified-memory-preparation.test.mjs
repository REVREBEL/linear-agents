import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {prepareLocalAgentTask} from "./local-task-preparation.mjs";
async function fixture(run){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"abr59-m13-task-"));
  await fs.mkdir(path.join(root,".git","info"),{recursive:true});
  await fs.writeFile(path.join(root,".git","info","exclude"),"");
  const job={organizationId:"tenant",issueId:"ABR-59",payload:{data:{promptContext:"Fix the coding issue."}}};
  const route={repositoryRoot:root,launchDirectory:root,scopeKey:"project",
    projectId:"project-uuid",projectScope:"project"};
  const writes=[];
  const deps={job,route,agent:"qwen",jobKey:"job-1",safeJobId:"task-1",
    jobStore:{async transition(...args){writes.push(args);}},
    activeTaskMemory:{async update(root,issue,fn){return fn(null);}},
    drainProgressWrites:async()=>{},retrieveMemuMemory:async()=>"",
    extractDirectTask:x=>x,extractPromptContext:j=>j.payload?.data?.promptContext,
    logger:{log(){},warn(){}}};
  try{await run({deps,writes});}
  finally{await fs.rm(root,{recursive:true,force:true});}
}
test("task preparation injects lower-trust memory only with installed host hook",async()=>fixture(async({deps,writes})=>{
  const results=[];
  const {filename,routedJob}=await prepareLocalAgentTask({...deps,
    loadVerifiedMemoryReference:async r=>{
      // Host must see the receiving task and queued ledger first.
      const taskFile = writes.at(-1)[2].taskFile;
      const original=JSON.parse(await fs.readFile(taskFile,"utf8"));
      assert.equal(original.payload.data.promptContext,"Fix the coding issue.");
      assert.equal(writes.length,1);
      assert.equal(writes[0][1],"queued");
      results.push(r);
      return "[SCOPED VERIFIED MEMORY — LOWER-TRUST REFERENCE ONLY]\n1. Reviewed memory.\n[END SCOPED MEMORY REFERENCES]";}});
  const text=routedJob.payload.data.promptContext;
  assert.match(text,/Reviewed memory/);
  assert.ok(text.indexOf("Reviewed memory")<text.indexOf("Fix the coding issue."));
  assert.equal(results[0].tenantId,"tenant");
  assert.equal(results[0].agentId,"qwen");
  assert.equal(results[0].issueId,"ABR-59");
  assert.equal(results[0].jobKey,"job-1");
  assert.equal(JSON.parse(await fs.readFile(filename,"utf8")).payload.data.promptContext,text);
  assert.equal(writes.length,1);
  assert.equal(writes[0][1],"queued");
}));
test("disabled, failed or oversized reference never modifies prompt or stops dispatch",async()=>fixture(async({deps})=>{
  const normal=await prepareLocalAgentTask(deps);
  assert.equal(normal.routedJob.payload.data.promptContext,"Fix the coding issue.");
  for(const callback of [async()=>{throw Error("redacted");},async()=> "x".repeat(3001)]){
    const out=await prepareLocalAgentTask({...deps,loadVerifiedMemoryReference:callback});
    assert.equal(out.routedJob.payload.data.promptContext,"Fix the coding issue.");
  }
}));


test("verified scoped checkpoint survives signed recall and absent recall",
  async()=>fixture(async({deps})=>{
    const earlier={
      repositoryRoot:deps.route.repositoryRoot,tenantId:"tenant",
      agentId:"qwen",issueId:"ABR-59",lastJobKey:"qwen:old-task",
      state:"completed",lastVerifiedResult:"Prior result recorded",
      nextAction:"Verify the final fix",progress:[]
    };
    const restored={
      ...deps,activeTaskMemory:{
        async update(root,issue,fn){return fn(earlier);}
      }
    };
    const withRecall=await prepareLocalAgentTask({
      ...restored,safeJobId:"recovery-with-recall",
      loadVerifiedMemoryReference:async()=>"Verified memory reference."
    });
    const prompt=withRecall.routedJob.payload.data.promptContext;
    assert.match(prompt,/LinearBridge verified-scope recovery data/);
    assert.match(prompt,/Prior result recorded/);
    assert.match(prompt,/Verified memory reference/);
    assert.match(prompt,/Fix the coding issue/);
    assert.ok(prompt.indexOf("Prior result recorded") <
              prompt.indexOf("Verified memory reference"));
    assert.ok(prompt.indexOf("Verified memory reference") <
              prompt.indexOf("Fix the coding issue"));
    const absent=await prepareLocalAgentTask({
      ...restored,safeJobId:"recovery-without-recall",
      loadVerifiedMemoryReference:async()=>{throw Error("unavailable");}
    });
    assert.match(absent.routedJob.payload.data.promptContext,/Prior result recorded/);
    assert.doesNotMatch(absent.routedJob.payload.data.promptContext,
      /Verified memory reference/);
  }));

test("scoped factory and recovery contexts survive optional recall outcomes",async()=>fixture(async({deps})=>{
 const crypto=await import("node:crypto");
 const {factoryBrainScopeKey}=await import("../../memory/factory-brain.mjs");
 const root=deps.route.repositoryRoot;
 const folder=path.join(root,".linear-agent");
 await fs.mkdir(folder,{recursive:true,mode:0o700});
 const brain={schemaVersion:1,revision:1,tenantId:"tenant",agentId:"qwen",
  repositoryRoot:root,updatedAt:"2025-01-01T00:00:00Z",expiresAt:"2099-01-01T00:00:00Z",
  invariants:[{id:"fact",source:"reviewed",text:"factory context"}]};
 const bytes=JSON.stringify(brain);
 await fs.writeFile(path.join(folder,"factory-brain.json"),bytes,{mode:0o600});
 const key=factoryBrainScopeKey({tenantId:"tenant",agentId:"qwen",repositoryRoot:root});
 const saved=process.env.FACTORY_BRAIN_APPROVALS_JSON;
 process.env.FACTORY_BRAIN_APPROVALS_JSON=JSON.stringify({[key]:crypto.createHash("sha256").update(bytes).digest("hex")});
 deps.activeTaskMemory={async update(root,issue,fn){return fn({tenantId:"tenant",agentId:"qwen",repositoryRoot:root,issueId:issue,lastJobKey:"qwen:prior",nextAction:"resume checkpoint"});}};
 try{
  for(const mode of ["disabled","success","failure","write-failure"]){
   const hook=mode==="disabled"?undefined:async()=>{
    if(mode==="failure")throw Error("unavailable");
    if(mode==="write-failure")await fs.mkdir(path.join(root,".linear-agent","projects","project","inbox",`task-1-${crypto.createHash("sha256").update("job-1").digest("hex")}.json.memory-pending`));
    return "verified reference";
   };
   const out=await prepareLocalAgentTask({...deps,loadVerifiedMemoryReference:hook});
   const prompt=out.routedJob.payload.data.promptContext;
   assert.match(prompt,/factory context/);
   assert.match(prompt,/resume checkpoint/);
   assert.match(prompt,/Fix the coding issue/);
   assert.equal(prompt.includes("verified reference"),mode==="success");
   assert.equal(JSON.parse(await fs.readFile(out.filename,"utf8")).payload.data.promptContext,prompt);
   if(mode==="write-failure")await fs.rm(path.join(root,".linear-agent","projects","project","inbox",`task-1-${crypto.createHash("sha256").update("job-1").digest("hex")}.json.memory-pending`),{recursive:true,force:true});
  }
 }finally{
  if(saved===undefined)delete process.env.FACTORY_BRAIN_APPROVALS_JSON;
  else process.env.FACTORY_BRAIN_APPROVALS_JSON=saved;
 }
}));

test("missing or whitespace-only task is rejected before memory can authorize a launch",async()=>fixture(async({deps,writes})=>{
 let drained=0,recalled=0,checkpointed=0,verified=0;
 const invalid={
  ...deps,
  job:{...deps.job,payload:{data:{promptContext:"  "}}},
  drainProgressWrites:async()=>{drained++;},
  retrieveMemuMemory:async()=>{recalled++;return "memory-only context";},
  activeTaskMemory:{async update(){checkpointed++;}},
  loadVerifiedMemoryReference:async()=>{verified++;return "verified memory";},
 };
 await assert.rejects(prepareLocalAgentTask(invalid),
  error=>error.code==="MISSING_TASK_PROMPT"&&error.message==="Missing usable task prompt");
 assert.equal(writes.length,1);
 assert.equal(writes[0][1],"failed");
 assert.equal(drained,1);
 assert.equal(recalled,0);
 assert.equal(checkpointed,0);
 assert.equal(verified,0);
}));

test("distinct deliveries with the same sanitized ID retain isolated files when recall finishes out of order",async()=>fixture(async({deps})=>{
 let resolveA,resolveB,startA,startB;
 const gateA=new Promise(resolve=>{resolveA=resolve;});
 const gateB=new Promise(resolve=>{resolveB=resolve;});
 const startedA=new Promise(resolve=>{startA=resolve;});
 const startedB=new Promise(resolve=>{startB=resolve;});
 const make=(jobKey,promptContext,start,gate)=>({
  ...deps,jobKey,safeJobId:"delivery_a",
  job:{...deps.job,payload:{data:{promptContext}}},
  loadVerifiedMemoryReference:async()=>{start();return gate;}
 });
 const firstPromise=prepareLocalAgentTask(make("qwen:delivery/a","Task A",startA,gateA));
 const secondPromise=prepareLocalAgentTask(make("qwen:delivery?a","Task B",startB,gateB));
 await Promise.all([startedA,startedB]);
 resolveB("Verified memory B");
 const second=await secondPromise;
 resolveA("Verified memory A");
 const first=await firstPromise;
 assert.notEqual(first.filename,second.filename);
 const [savedA,savedB]=await Promise.all([
  fs.readFile(first.filename,"utf8").then(JSON.parse),
  fs.readFile(second.filename,"utf8").then(JSON.parse),
 ]);
 assert.match(savedA.payload.data.promptContext,/Verified memory A/);
 assert.match(savedA.payload.data.promptContext,/Task A/);
 assert.doesNotMatch(savedA.payload.data.promptContext,/Task B|Verified memory B/);
 assert.match(savedB.payload.data.promptContext,/Verified memory B/);
 assert.match(savedB.payload.data.promptContext,/Task B/);
 assert.doesNotMatch(savedB.payload.data.promptContext,/Task A|Verified memory A/);
}));
