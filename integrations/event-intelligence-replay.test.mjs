import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {replayHistoricalGithubEvents,summarizeShadowDecisionAgreement}
  from './event-intelligence-replay.mjs';

async function fixture(fn){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'abr18-history-'));
  const output=await fs.mkdtemp(path.join(os.tmpdir(),'abr18-replay-'));
  try{
    const journal=path.join(root,'events.jsonl');
    const entry={
      source:'chatgpt',event:'pull_request',action:'opened',
      delivery:'historic-event-0001',repository:'REVREBEL/linear-agents',
      number:298,headSha:'a'.repeat(40),installationId:173880347,
      actorLogin:'developer',actorId:123,authorType:'User',
    };
    await fs.writeFile(journal,[JSON.stringify(entry),
      JSON.stringify({...entry,delivery:'historic-event-0002',action:'closed'}),
      '{malformed-json',JSON.stringify({...entry,delivery:'historic-event-0003',
        event:'unsupported'})].join('\n')+'\n',{mode:0o600});
    await fn({root,journal,output});
  } finally {await fs.rm(root,{recursive:true,force:true});
    await fs.rm(output,{recursive:true,force:true});}
}
test('historical journal replay is isolated, conservative, and idempotent',async()=>
  fixture(async({journal,output})=>{
    const opts={journalPath:journal,outputRoot:output,maxEvents:4};
    const first=await replayHistoricalGithubEvents(opts);
    assert.equal(first.examined,4);
    assert.equal(first.recorded,2);
    assert.equal(first.invalid,1);
    assert.equal(first.skipped,1);
    assert.equal(first.decisions.defer,1);
    assert.equal(first.decisions.ignore,1);
    const second=await replayHistoricalGithubEvents(opts);
    assert.equal(second.duplicates,2);
    assert.equal(second.recorded,0);
    const folder=path.join(output,'event-intelligence','shadow');
    const names=await fs.readdir(folder);
    assert.equal(names.length,2);
    const record=JSON.parse(await fs.readFile(path.join(folder,names[0]),'utf8'));
    assert.equal(record.dispatched,false);
    assert.equal(record.target.prAuthorLogin,null);
    assert.equal(record.semanticWorkKey?.length,64);
  }));
test('replay limit bounds examined events rather than successful events',async()=>
  fixture(async({journal,output})=>{
    const result=await replayHistoricalGithubEvents({
      journalPath:journal,outputRoot:output,maxEvents:1,
    });
    assert.equal(result.examined,1);
    assert.equal(result.recorded,1);
  }));
test('read-only agreement metrics return no fabricated model results',async()=>
  fixture(async({journal,output})=>{
    await replayHistoricalGithubEvents({journalPath:journal,outputRoot:output});
    const metrics=await summarizeShadowDecisionAgreement({outputRoot:output});
    assert.equal(metrics.examined,0);
    assert.equal(metrics.classified,0);
  }));
test('replay refuses execution inside journal parent directory',async()=>
  fixture(async({root,journal})=>{
    await assert.rejects(replayHistoricalGithubEvents({
      journalPath:journal,outputRoot:path.join(root,'replay'),
    }),/CONFIG_DENIED/);
  }));
