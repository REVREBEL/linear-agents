import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {evaluateLabeledShadowQuality} from './event-intelligence-quality.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hex=char=>char.repeat(64);
const base={schemaVersion:1,state:'classified',advisory:true,dispatched:false,
  modelId:'test-inference',deterministicDecision:'defer',agreement:false};
async function setup(fn){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'abr18-quality-'));
  const dir=path.join(root,'event-intelligence','model-decisions');
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  const file=path.join(root,'verified-labels.jsonl');
  async function receipt(hash,decision,intent,other={}){
    const raw={...base,deliveryHash:hash,sourceHash:hex('b'),
      modelDecision:{decision,intent},...other};
    await fs.writeFile(path.join(dir,hash+'.json'),
      JSON.stringify({...raw,integrityHash:digest(raw)})+'\n',{mode:0o600});
  }
  async function labels(rows){
    await fs.writeFile(file,rows.map(row=>JSON.stringify({
      deliveryHash:row.deliveryHash,sourceHash:row.sourceHash||hex('b'),
      expectedDecision:row.expectedDecision,
      expectedIntent:row.expectedIntent||'initial_pr_review',
      labelSource:'human_verified',evidenceRef:'github:REVREBEL/linear-agents#300',
      reviewedAt:'2026-12-05T00:00:00Z',
    })).join('\n')+'\n',{mode:0o600});
  }
  try{await fn({root,dir,file,receipt,labels});}
  finally{await fs.rm(root,{recursive:true,force:true});}
}

test('no labels or no model responses yields null quality rather than invented accuracy',
  ()=>setup(async({root})=>{
    const result=await evaluateLabeledShadowQuality({outputRoot:root});
    assert.equal(result.qualityStatus,'not_evaluated');
    assert.equal(result.decisionAccuracy,null);
    assert.equal(result.missedActionableRate,null);
    assert.equal(result.modelReceipts,0);
  }));

test('independently labeled classification tracks misses, false positives and intent',
  ()=>setup(async({root,file,receipt,labels})=>{
    const a=hex('a'),b=hex('c'),c=hex('d');
    await receipt(a,'ignore','informational');
    await receipt(b,'dispatch','initial_pr_review');
    await receipt(c,'needs_human_review','clarification');
    await labels([
      {deliveryHash:a,expectedDecision:'dispatch'},
      {deliveryHash:b,expectedDecision:'ignore'},
      {deliveryHash:c,expectedDecision:'needs_human_review',
        expectedIntent:'clarification'},
    ]);
    const r=await evaluateLabeledShadowQuality({outputRoot:root,labelPath:file});
    assert.equal(r.qualityStatus,'measured');
    assert.equal(r.decisionAccuracy,1/3);
    assert.equal(r.intentAccuracy,2/3);
    assert.equal(r.missedActionable,1);
    assert.equal(r.falseActionable,1);
    assert.equal(r.missedActionableRate,1/2);
    assert.equal(r.falseActionableRate,1);
    assert.equal(r.unmatchedLabels,0);
  }));

test('provider outage remains unavailable and does not fabricate a score',
  ()=>setup(async({root,file,receipt,labels})=>{
    const a=hex('a');
    await receipt(a,'ignore','informational',{
      state:'inference_unavailable',modelDecision:null});
    await labels([{deliveryHash:a,expectedDecision:'dispatch'}]);
    const r=await evaluateLabeledShadowQuality({outputRoot:root,labelPath:file});
    assert.equal(r.labeledUnavailable,1);
    assert.equal(r.labeledClassified,0);
    assert.equal(r.qualityStatus,'not_evaluated');
    assert.equal(r.decisionAccuracy,null);
  }));

test('unmatched stale source hashes cannot be scored',
  ()=>setup(async({root,file,receipt,labels})=>{
    const a=hex('a');
    await receipt(a,'dispatch','initial_pr_review');
    await labels([{deliveryHash:a,sourceHash:hex('e'),expectedDecision:'dispatch'}]);
    const r=await evaluateLabeledShadowQuality({outputRoot:root,labelPath:file});
    assert.equal(r.labeledClassified,0);
    assert.equal(r.unmatchedLabels,1);
    assert.equal(r.decisionAccuracy,null);
    assert.equal(r.qualityStatus,'not_evaluated');
  }));

test('duplicate labels fail closed rather than double weighting examples',
  ()=>setup(async({root,file,receipt,labels})=>{
    const a=hex('a');
    await receipt(a,'dispatch','initial_pr_review');
    await labels([{deliveryHash:a,expectedDecision:'dispatch'},
      {deliveryHash:a,expectedDecision:'ignore'}]);
    await assert.rejects(evaluateLabeledShadowQuality({outputRoot:root,labelPath:file}),
      /DUPLICATE_LABEL/);
  }));

test('tampered receipts are excluded and tracked as invalid',
  ()=>setup(async({root,file,receipt,labels,dir})=>{
    const a=hex('a');
    await receipt(a,'dispatch','initial_pr_review');
    await labels([{deliveryHash:a,expectedDecision:'dispatch'}]);
    const dest=path.join(dir,a+'.json');
    const raw=JSON.parse(await fs.readFile(dest,'utf8'));
    raw.modelDecision.decision='ignore';
    await fs.writeFile(dest,JSON.stringify(raw)+'\n');
    const r=await evaluateLabeledShadowQuality({outputRoot:root,labelPath:file});
    assert.equal(r.invalidReceipts,1);
    assert.equal(r.labeledClassified,0);
  }));

test('world-readable ground-truth labels are rejected',
  ()=>setup(async({root,file,labels})=>{
    await labels([{deliveryHash:hex('a'),expectedDecision:'dispatch'}]);
    await fs.chmod(file,0o644);
    await assert.rejects(evaluateLabeledShadowQuality({outputRoot:root,labelPath:file}),
      /PRIVATE_FILE_REQUIRED/);
  }));

test('invalid label source and missing evidence are rejected',
  ()=>setup(async({root,file})=>{
    await fs.writeFile(file,JSON.stringify({
      deliveryHash:hex('a'),sourceHash:hex('b'),expectedDecision:'dispatch',
      expectedIntent:'initial_pr_review',labelSource:'deterministic',
      evidenceRef:'',reviewedAt:'2026-12-05T00:00:00Z'})+'\n',{mode:0o600});
    await assert.rejects(evaluateLabeledShadowQuality({outputRoot:root,labelPath:file}),
      /INVALID_LABEL/);
  }));
