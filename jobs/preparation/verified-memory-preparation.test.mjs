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
      const original=JSON.parse(await fs.readFile(path.join(deps.route.repositoryRoot,
        ".linear-agent/projects/project/inbox/task-1.json"),"utf8"));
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
   const pending=path.join(root,".linear-agent/projects/project/inbox/task-1.json.memory-pending");
   const hook=mode==="disabled"?undefined:async()=>{
    if(mode==="failure")throw Error("unavailable");
    if(mode==="write-failure")await fs.mkdir(pending);
    return "verified reference";
   };
   const out=await prepareLocalAgentTask({...deps,loadVerifiedMemoryReference:hook});
   const prompt=out.routedJob.payload.data.promptContext;
   assert.match(prompt,/factory context/);
   assert.match(prompt,/resume checkpoint/);
   assert.match(prompt,/Fix the coding issue/);
   assert.equal(prompt.includes("verified reference"),mode==="success");
   assert.equal(JSON.parse(await fs.readFile(out.filename,"utf8")).payload.data.promptContext,prompt);
   if(mode==="write-failure")await fs.rm(pending,{recursive:true,force:true});
  }
 }finally{
  if(saved===undefined)delete process.env.FACTORY_BRAIN_APPROVALS_JSON;
  else process.env.FACTORY_BRAIN_APPROVALS_JSON=saved;
 }
}));
