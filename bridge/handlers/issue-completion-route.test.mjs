import test from "node:test";
import assert from "node:assert/strict";
import {Readable} from "node:stream";
import {createIssueCompletionRoute} from "./issue-completion-route.mjs";
async function dispatch({authorized=true,onIssueCompletionHint=async()=>{},records=[]}={}){
 const issueId="dcedfdda-3793-4c5f-aa63-703897e9618b";
 const req=Readable.from([Buffer.from(JSON.stringify({issueId}))]);
 req.method="POST";req.headers={authorization:authorized?"Bearer bridge-key":"Bearer invalid"};
 const response={writeHead(code){this.code=code;},end(body){this.payload=JSON.parse(body);}};
 let notified=0;
 const route=createIssueCompletionRoute({sharedSecret:"bridge-key",
   jobStore:{async findByIssueId(){return records;},async transition(){throw Error("unexpected transition");}},
   cleanupMacTrae:async()=>{},osxProjectsRoot:"/tmp",
   onIssueCompletionHint:async (...args)=>{notified++;await onIssueCompletionHint(...args);}});
 const handled=await route(req,response,{url:new URL("http://localhost/issue-completed")});
 return {handled,response,notified,issueId};
}
test("completion hint is emitted only after authentication, without PR or candidate data",async()=>{
 const events=[];
 const ok=await dispatch({onIssueCompletionHint:e=>events.push(e)});
 assert.equal(ok.handled,true);assert.equal(ok.response.code,200);
 assert.deepEqual(events,[{issueId:ok.issueId}]);
 const denied=await dispatch({authorized:false});
 assert.equal(denied.response.code,401);assert.equal(denied.notified,0);
});
test("memory hint denial never blocks confirmed issue cleanup response",async()=>{
 const result=await dispatch({onIssueCompletionHint:async()=>{throw Error("private cause");}});
 assert.equal(result.response.code,200);assert.equal(result.response.payload.cleaned,0);
});

test("accepted root promotion hint preserves canonical admission file",async()=>{
 const os=await import("node:os"), fs=await import("node:fs/promises"), path=await import("node:path");
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"abr59-hint-"));
 try{
   const task=path.join(root,".linear-agent","projects","project","inbox","job.json");
   await fs.mkdir(path.dirname(task),{recursive:true});await fs.writeFile(task,'{"task":"approved"}');
   const issueId="dcedfdda-3793-4c5f-aa63-703897e9618b";
   const req=Readable.from([Buffer.from(JSON.stringify({issueId}))]);req.method="POST";
   req.headers={authorization:"Bearer bridge-key"};
   const response={writeHead(code){this.code=code;},end(body){this.data=JSON.parse(body);}};
   const transitions=[],events=[];
   const route=createIssueCompletionRoute({sharedSecret:"bridge-key",
     jobStore:{async findByIssueId(id){assert.equal(id,issueId);return[{key:"mock:delivery",state:"awaiting_external",taskFile:task}]},
       async transition(...args){transitions.push(args)}},
     cleanupMacTrae:async()=>{throw Error("unexpected remote cleanup")},
     onIssueCompletionHint:async scope=>{
       events.push(scope);
       assert.equal(await fs.readFile(task,"utf8"),'{"task":"approved"}');
       return {status:"accepted",jobKey:"mock:delivery"};
     }});
   assert.equal(await route(req,response,{url:new URL("http://local/issue-completed")}),true);
   assert.equal(response.code,200);
   assert.deepEqual(response.data,{ok:true,issueId,cleaned:0,memoryVerificationPending:true,retained:1});
   assert.deepEqual(events,[{issueId}]);
   assert.equal(transitions.length,1);
   assert.equal(transitions[0][0],"mock:delivery");
   assert.equal(transitions[0][2].memoryVerificationPending,true);
   assert.equal(await fs.readFile(task,"utf8"),'{"task":"approved"}');
 }finally{await fs.rm(root,{recursive:true,force:true})}
});

test("ordinary cleanup proceeds when operator denies or host is missing",async()=>{
 const os=await import("node:os"),fs=await import("node:fs/promises"),path=await import("node:path");
 for(const hint of [undefined,async()=>({status:"denied"})]){
   const root=await fs.mkdtemp(path.join(os.tmpdir(),"abr59-clean-"));
   try{
     const file=path.join(root,".linear-agent","projects","p","inbox","job.json");
     await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,"{}");
     const req=Readable.from([Buffer.from('{"issueId":"dcedfdda-3793-4c5f-aa63-703897e9618b"}')]);
     req.method="POST";req.headers={authorization:"Bearer bridge-key"};
     const res={writeHead(code){this.code=code},end(body){this.data=JSON.parse(body)}};
     const transitions=[];
     const route=createIssueCompletionRoute({sharedSecret:"bridge-key",
       jobStore:{async findByIssueId(id){assert.equal(id,"dcedfdda-3793-4c5f-aa63-703897e9618b");return[{key:"mock:delivery",state:"completed",taskFile:file}]},
         async transition(key,state,metadata){transitions.push({key,state,metadata})}},
       cleanupMacTrae:async()=>{},onIssueCompletionHint:hint});
     await route(req,res,{url:new URL("http://local/issue-completed")});
     assert.equal(res.code,200);assert.equal(res.data.cleaned,1);
     assert.equal(res.data.memoryVerificationPending,undefined);
     assert.equal(transitions.length,1);
     await assert.rejects(fs.access(file),error=>error.code==="ENOENT");
   }finally{await fs.rm(root,{recursive:true,force:true})}
 }
});

test("root-accepted retention survives later duplicate callbacks, timeout and feature disable",async()=>{
 const os=await import("node:os"),fs=await import("node:fs/promises"),path=await import("node:path");
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"abr59-retention-replay-"));
 try{
   const file=path.join(root,".linear-agent","projects","project","inbox","job.json");
   await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,"verified original");
   const issueId="dcedfdda-3793-4c5f-aa63-703897e9618b";
   const record={key:"mock:authentic-delivery",state:"awaiting_external",taskFile:file};
   let accepts=0,writes=0;
   const store={
     async findByIssueId(id){assert.equal(id,issueId);return[structuredClone(record)]},
     async transition(key,state,patch){
       assert.equal(key,record.key);assert.equal(state,record.state);
       Object.assign(record,patch);writes++;
     }
   };
   const callbacks=[async()=>{accepts++;return {status:"accepted",jobKey:record.key}},
     async()=>{throw Error("duplicate in progress")},
     async()=>({status:"denied"}),undefined];
   for(let step=0;step<callbacks.length;step++){
     const request=Readable.from([Buffer.from(JSON.stringify({issueId}))]);
     request.method="POST";request.headers={authorization:"Bearer bridge-key"};
     const response={writeHead(status){this.status=status},end(body){this.data=JSON.parse(body)}};
     const route=createIssueCompletionRoute({sharedSecret:"bridge-key",jobStore:store,
       cleanupMacTrae:async()=>{throw Error("unexpected remote cleanup")},
       onIssueCompletionHint:callbacks[step]});
     await route(request,response,{url:new URL("http://local/issue-completed")});
     assert.equal(response.status,200);
     assert.deepEqual(response.data,{ok:true,issueId,cleaned:0,memoryVerificationPending:true,retained:1});
     assert.equal(record.memoryVerificationPending,true);
     assert.equal(await fs.readFile(file,"utf8"),"verified original");
   }
   assert.equal(accepts,1);
   assert.equal(writes,1,"duplicate callbacks must not rewrite or requeue accepted intents");
 }finally{await fs.rm(root,{recursive:true,force:true})}
});
test("failed durable retention persistence never deletes the original task",async()=>{
 const os=await import("node:os"),fs=await import("node:fs/promises"),path=await import("node:path");
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"abr59-retention-error-"));
 try{
   const file=path.join(root,".linear-agent","projects","project","inbox","job.json");
   await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,"original");
   const req=Readable.from([Buffer.from('{"issueId":"dcedfdda-3793-4c5f-aa63-703897e9618b"}')]);
   req.method="POST";req.headers={authorization:"Bearer bridge-key"};
   const route=createIssueCompletionRoute({sharedSecret:"bridge-key",
     jobStore:{async findByIssueId(id){assert.equal(id,"dcedfdda-3793-4c5f-aa63-703897e9618b");return [{key:"mock:job",state:"awaiting_external",taskFile:file}]},
       async transition(){throw Error("disk unavailable")}},
     cleanupMacTrae:async()=>{},
     onIssueCompletionHint:async()=>({status:"accepted",jobKey:"mock:job"})});
   const response={writeHead(){},end(){}};
   await assert.rejects(route(req,response,{url:new URL("http://local/issue-completed")}),/disk unavailable/);
   assert.equal(await fs.readFile(file,"utf8"),"original");
 }finally{await fs.rm(root,{recursive:true,force:true})}
});

test("root-approved job key retains only its own task when an issue has other deliveries",async()=>{
 const fs=await import("node:fs/promises"),os=await import("node:os"),path=await import("node:path");
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"abr59-exact-key-"));
 try{
   const issueId="dcedfdda-3793-4c5f-aa63-703897e9618b";
   const dir=path.join(root,".linear-agent","projects","project","inbox");
   await fs.mkdir(dir,{recursive:true});
   const pinned=path.join(dir,"approved.json"),other=path.join(dir,"unrelated.json");
   await fs.writeFile(pinned,"approved");await fs.writeFile(other,"other");
   const records=[{key:"mock:pinned",state:"awaiting_external",taskFile:pinned},
     {key:"mock:unrelated",state:"completed",taskFile:other}];
   const saved=[];
   const req=Readable.from([Buffer.from(JSON.stringify({issueId}))]);
   req.method="POST";req.headers={authorization:"Bearer bridge-key"};
   const response={writeHead(code){this.code=code},end(data){this.payload=JSON.parse(data)}};
   const handler=createIssueCompletionRoute({sharedSecret:"bridge-key",
     jobStore:{async findByIssueId(id){assert.equal(id,issueId);return records},
       async transition(key,state,updates){saved.push({key,state,updates})}},
     cleanupMacTrae:async()=>{},
     onIssueCompletionHint:async()=>({status:"accepted",jobKey:"mock:pinned"})});
   await handler(req,response,{url:new URL("http://local/issue-completed")});
   assert.equal(response.code,200);
   assert.deepEqual(response.payload,{ok:true,issueId,cleaned:1,memoryVerificationPending:true,retained:1});
   assert.equal(await fs.readFile(pinned,"utf8"),"approved");
   await assert.rejects(fs.access(other),error=>error.code==="ENOENT");
   assert.deepEqual(saved.map(x=>x.key),["mock:pinned","mock:unrelated"]);
   assert.equal(saved[0].updates.memoryVerificationPending,true);
   assert.ok(saved[1].updates.inboxClearedAt);
 }finally{await fs.rm(root,{recursive:true,force:true})}
});

test("uncertain first response retains admission proof until reconciliation",async()=>{
 const fs=await import("node:fs/promises"),os=await import("node:os"),path=await import("node:path");
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"abr59-first-timeout-"));
 try{
   const issueId="dcedfdda-3793-4c5f-aa63-703897e9618b";
   const file=path.join(root,".linear-agent","projects","project","inbox","job.json");
   await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,"original");
   const record={key:"mock:canonical",state:"awaiting_external",taskFile:file};
   const handler=createIssueCompletionRoute({sharedSecret:"bridge-key",
     jobStore:{async findByIssueId(id){assert.equal(id,issueId);return [record]},
       async transition(key,state,metadata){assert.equal(key,record.key);Object.assign(record,metadata)}},
     cleanupMacTrae:async()=>{},
     onIssueCompletionHint:async()=>{throw Error("network timeout after possible enqueue")}});
   const req=Readable.from([Buffer.from(JSON.stringify({issueId}))]);
   req.method="POST";req.headers={authorization:"Bearer bridge-key"};
   const response={writeHead(code){this.code=code},end(data){this.body=JSON.parse(data)}};
   await handler(req,response,{url:new URL("http://local/issue-completed")});
   assert.equal(response.code,200);
   assert.deepEqual(response.body,{ok:true,issueId,cleaned:0,memoryVerificationPending:true,retained:1});
   assert.equal(record.memoryVerificationPending,true);
   assert.equal(await fs.readFile(file,"utf8"),"original");
 }finally{await fs.rm(root,{recursive:true,force:true})}
});

test("verified issue completion removes only canonical Mock runtime envelopes and closes their ledger records",async()=>{
 const fs=await import("node:fs/promises"),os=await import("node:os"),path=await import("node:path");
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"abr-mock-inbox-cleanup-"));
 try{
  const jobsDir=path.join(root,"linear-jobs"),mockDir=path.join(jobsDir,"mock");
  const outside=path.join(root,"outside.json");
  await fs.mkdir(mockDir,{recursive:true});await fs.writeFile(outside,"keep");
  const issueId="2e3a22b7-4b68-4316-bf85-20c9f9d28a04";
  const records=[];
  for(const deliveryId of ["4bdf90e32439321631aa120b79063c5637ef1f6dd47a2289f66731e142f3ceee",
    "fb19309ea9665c5bc84d0b49b1d0ce0bcef0bc92333323d2772cfc89d063ed19",
    "836d6dc89783a518687c16d1952ac1f243edbe2ab47bec30872539ab3c234f35"]){
   const file=path.join(mockDir,deliveryId+".json");
   await fs.writeFile(file,JSON.stringify({issueId,deliveryId}),{mode:0o600});
   records.push({key:"mock:"+deliveryId,agent:"mock",issueId,deliveryId,jobId:deliveryId,
    state:"awaiting_external",taskFile:file});
  }
  records.push({key:"mock:unsafe",agent:"mock",issueId,deliveryId:"unsafe",
   state:"awaiting_external",taskFile:outside});
  const transitions=[];
  const store={
   async findByIssueId(id){assert.equal(id,issueId);return records;},
   async transition(key,state,updates){
    const record=records.find(item=>item.key===key);
    Object.assign(record,updates,{state});
    transitions.push({key,state,updates});
   }
  };
  const request=()=>{const req=Readable.from([Buffer.from(JSON.stringify({issueId}))]);
   req.method="POST";req.headers={authorization:"Bearer bridge-key"};return req;};
  const response=()=>({writeHead(code){this.code=code;},end(body){this.body=JSON.parse(body);}});
  const handler=createIssueCompletionRoute({sharedSecret:"bridge-key",jobStore:store,
   cleanupMacTrae:async()=>{},jobsDir,onIssueCompletionHint:async()=>({status:"denied"})});
  const first=response();
  await handler(request(),first,{url:new URL("http://local/issue-completed")});
  assert.equal(first.code,200);
  assert.deepEqual(first.body,{ok:true,issueId,cleaned:3});
  assert.equal(transitions.length,3);
  for(const record of records.filter(item=>item.deliveryId!=="unsafe")){
   assert.equal(record.state,"completed");
   assert.ok(record.inboxClearedAt);
   assert.ok(record.completionConfirmedAt);
   await assert.rejects(fs.access(record.taskFile),error=>error.code==="ENOENT");
  }
  assert.equal(await fs.readFile(outside,"utf8"),"keep");
  const second=response();
  await handler(request(),second,{url:new URL("http://local/issue-completed")});
  assert.deepEqual(second.body,{ok:true,issueId,cleaned:0});
  assert.equal(transitions.length,3,"replayed completion must be idempotent");
 }finally{await fs.rm(root,{recursive:true,force:true})}
});

test("completed local inbox cleanup is idempotent after a retained job replay",async()=>{
 const fs=await import("node:fs/promises"),os=await import("node:os"),path=await import("node:path");
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),"abr118-cleared-"));
 const inbox=path.join(dir,".linear-agent","projects","project","inbox");
 const file=path.join(inbox,"previously-cleared.json");
 try{
  await fs.mkdir(inbox,{recursive:true});
  await fs.writeFile(file,"original");
  await fs.chmod(inbox,0o500);
  const issueId="dcedfdda-3793-4c5f-aa63-703897e9618b";
  const req=Readable.from([Buffer.from(JSON.stringify({issueId}))]);
  req.method="POST";req.headers={authorization:"Bearer bridge-key"};
  const res={writeHead(code){this.code=code},end(body){this.body=JSON.parse(body)}};
  const route=createIssueCompletionRoute({
   sharedSecret:"bridge-key",jobStore:{
    async findByIssueId(){return [{key:"mock:cleared",state:"awaiting_external",taskFile:file,inboxClearedAt:"2026-12-08T00:00:00Z"}]},
    async transition(){throw Error("already-cleared task must not transition")}
   },cleanupMacTrae:async()=>{},onIssueCompletionHint:async()=>({status:"denied"})
  });
  await route(req,res,{url:new URL("http://localhost/issue-completed")});
  assert.equal(res.code,200);assert.equal(res.body.cleaned,0);
  assert.equal(await fs.readFile(file,"utf8"),"original");
 }finally{await fs.chmod(inbox,0o700);await fs.rm(dir,{recursive:true,force:true})}
});

test("protected Mock completion retains only the pinned envelope across replays",async()=>{
 const fs=await import("node:fs/promises"),os=await import("node:os"),path=await import("node:path");
 const root=await fs.mkdtemp(path.join(os.tmpdir(),"mock-memory-retention-"));
 try{
  const jobsDir=path.join(root,"jobs"),dir=path.join(jobsDir,"mock");await fs.mkdir(dir,{recursive:true});
  const issueId="dcedfdda-3793-4c5f-aa63-703897e9618b";
  const records=["a","b"].map(char=>{const deliveryId=char.repeat(64);return {key:"mock:"+deliveryId,agent:"mock",deliveryId,jobId:deliveryId,state:"awaiting_external",taskFile:path.join(dir,deliveryId+".json")}});
  for(const record of records)await fs.writeFile(record.taskFile,"original");
  const store={async findByIssueId(){return structuredClone(records)},async transition(key,state,patch){Object.assign(records.find(r=>r.key===key),patch,{state});}};
  let callback=async()=>({status:"accepted",jobKey:records[0].key});
  const invoke=async hint=>{const req=Readable.from([Buffer.from(JSON.stringify({issueId}))]);req.method="POST";req.headers={authorization:"Bearer bridge-key"};const res={writeHead(code){this.code=code},end(body){this.data=JSON.parse(body)}};await createIssueCompletionRoute({sharedSecret:"bridge-key",jobStore:store,jobsDir,onIssueCompletionHint:hint})(req,res,{url:new URL("http://local/issue-completed")});return res;};
  let result=await invoke(callback);assert.equal(result.data.retained,1);assert.equal(result.data.cleaned,1);
  assert.equal(records[0].memoryVerificationPending,true);assert.equal(await fs.readFile(records[0].taskFile,"utf8"),"original");await assert.rejects(fs.access(records[1].taskFile),{code:"ENOENT"});
  for(const hint of [async()=>({status:"denied"}),async()=>{throw Error("timeout")},undefined]){
   result=await invoke(hint);assert.equal(result.data.retained,1);assert.equal(result.data.cleaned,0);assert.equal(await fs.readFile(records[0].taskFile,"utf8"),"original");
  }
  records[0].memoryVerificationPending=false;result=await invoke(async()=>{throw Error("lost response")});assert.equal(result.data.retained,1);assert.equal(records[0].memoryVerificationPending,true);
 }finally{await fs.rm(root,{recursive:true,force:true})}
});
