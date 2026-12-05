import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const HEX=/^[a-f0-9]{64}$/;
const CHOICES=new Set(['ignore','defer','dispatch','needs_human_review']);
const INTENTS=new Set(['initial_pr_review','revision_review','implementation_followup',
  'clarification','ci_failure','dependency_security','informational']);
const fail=reason=>Error('EVENT_INTELLIGENCE_QUALITY_'+reason);
const integrity=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const attention=decision=>decision==='dispatch'||decision==='needs_human_review';

async function readPrivateFile(file,maxSize=16384) {
  const stat=await fs.lstat(file);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.uid!==process.getuid()||
    (stat.mode&0o077)!==0||stat.size>maxSize) throw fail('PRIVATE_FILE_REQUIRED');
  return fs.readFile(file,'utf8');
}
async function privateDirectory(dir) {
  const st=await fs.lstat(dir);
  if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||
    (st.mode&0o077)!==0) throw fail('PRIVATE_DIRECTORY_REQUIRED');
}

function validateLabel(label) {
  if(!label||typeof label!=='object'||Array.isArray(label)||
    !HEX.test(label.deliveryHash||'')||!HEX.test(label.sourceHash||'')||
    !CHOICES.has(label.expectedDecision)||!INTENTS.has(label.expectedIntent)||
    label.labelSource!=='human_verified'||
    typeof label.evidenceRef!=='string'||!label.evidenceRef.trim()||
    label.evidenceRef.length>256||
    typeof label.reviewedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(label.reviewedAt)||
    !Number.isFinite(Date.parse(label.reviewedAt)))
    throw fail('INVALID_LABEL');
  return label;
}
function validateReceipt(receipt,filename) {
  if(!receipt||!HEX.test(receipt.integrityHash||'')||
    integrity(Object.fromEntries(Object.entries(receipt)
      .filter(([key])=>key!=='integrityHash')))!==receipt.integrityHash||
    !HEX.test(receipt.deliveryHash||'')||!HEX.test(receipt.sourceHash||'')||
    filename!==receipt.deliveryHash+'.json'||receipt.advisory!==true||
    receipt.dispatched!==false||
    !['classified','inference_unavailable'].includes(receipt.state))
    throw fail('INVALID_RECEIPT');
  if(receipt.state==='classified'&&
    (!CHOICES.has(receipt.modelDecision?.decision)||
     !INTENTS.has(receipt.modelDecision?.intent)))
    throw fail('INVALID_RECEIPT');
  return receipt;
}

// Labels are independently adjudicated and explicitly linked to a source hash.
// Deterministic decisions are never treated as ground truth.
export async function evaluateLabeledShadowQuality({
  outputRoot,labelPath=null,maxFiles=10000,maxLabels=10000,
}={}) {
  if(!path.isAbsolute(outputRoot||'')||
    (labelPath!==null&&!path.isAbsolute(labelPath))||
    !Number.isSafeInteger(maxFiles)||maxFiles<1||maxFiles>100000||
    !Number.isSafeInteger(maxLabels)||maxLabels<1||maxLabels>100000)
    throw fail('CONFIG_DENIED');
  const labels=new Map();
  if(labelPath!==null) {
    const raw=await readPrivateFile(labelPath,maxLabels*1024);
    for(const line of raw.split('\n')) {
      if(!line.trim()) continue;
      if(labels.size>=maxLabels||Buffer.byteLength(line)>1024)
        throw fail('LABEL_BUDGET_EXCEEDED');
      let label;
      try{label=validateLabel(JSON.parse(line));}
      catch{throw fail('INVALID_LABEL');}
      if(labels.has(label.deliveryHash)) throw fail('DUPLICATE_LABEL');
      labels.set(label.deliveryHash,label);
    }
  }
  const metrics={
    labels:labels.size,modelReceipts:0,classified:0,unavailable:0,
    labeledClassified:0,labeledUnavailable:0,unmatchedLabels:0,invalidReceipts:0,
    decisionCorrect:0,intentCorrect:0,missedActionable:0,falseActionable:0,
    actionableLabels:0,nonActionableLabels:0,
    decisionAccuracy:null,intentAccuracy:null,missedActionableRate:null,
    falseActionableRate:null,qualityStatus:'not_evaluated',
  };
  const matched=new Set();
  const dir=path.join(outputRoot,'event-intelligence','model-decisions');
  let iterator;
  try{await privateDirectory(outputRoot);await privateDirectory(path.join(outputRoot,'event-intelligence'));
    await privateDirectory(dir); iterator=await fs.opendir(dir);}
  catch(error){if(error.code==='ENOENT') {
    metrics.unmatchedLabels=labels.size;return Object.freeze(metrics);
  } throw error;}
  try{
    for await(const entry of iterator) {
      if(!/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      if(metrics.modelReceipts>=maxFiles) throw fail('RECEIPT_BUDGET_EXCEEDED');
      metrics.modelReceipts++;
      let receipt;
      try{receipt=validateReceipt(JSON.parse(
        await readPrivateFile(path.join(dir,entry.name))),entry.name);}
      catch{metrics.invalidReceipts++;continue;}
      if(receipt.state==='inference_unavailable') metrics.unavailable++;
      else metrics.classified++;
      const label=labels.get(receipt.deliveryHash);
      if(!label||label.sourceHash!==receipt.sourceHash) continue;
      matched.add(receipt.deliveryHash);
      if(receipt.state==='inference_unavailable') {
        metrics.labeledUnavailable++;continue;
      }
      metrics.labeledClassified++;
      if(receipt.modelDecision.decision===label.expectedDecision)
        metrics.decisionCorrect++;
      if(receipt.modelDecision.intent===label.expectedIntent)
        metrics.intentCorrect++;
      if(attention(label.expectedDecision)) {
        metrics.actionableLabels++;
        if(!attention(receipt.modelDecision.decision)) metrics.missedActionable++;
      } else {
        metrics.nonActionableLabels++;
        if(attention(receipt.modelDecision.decision)) metrics.falseActionable++;
      }
    }
  }finally{await iterator.close().catch(()=>{});}
  metrics.unmatchedLabels=labels.size-matched.size;
  if(metrics.labeledClassified) {
    metrics.decisionAccuracy=metrics.decisionCorrect/metrics.labeledClassified;
    metrics.intentAccuracy=metrics.intentCorrect/metrics.labeledClassified;
    metrics.missedActionableRate=metrics.actionableLabels ?
      metrics.missedActionable/metrics.actionableLabels:null;
    metrics.falseActionableRate=metrics.nonActionableLabels ?
      metrics.falseActionable/metrics.nonActionableLabels:null;
    metrics.qualityStatus=(metrics.unmatchedLabels||metrics.labeledUnavailable||
      metrics.invalidReceipts) ? 'partial' : 'measured';
  }
  return Object.freeze(metrics);
}
