import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { normalizeVerifiedGithubEvent, classifyEventIntelligence,
  recordEventIntelligenceShadow } from './event-intelligence.mjs';

const fail = label => Error('EVENT_INTELLIGENCE_REPLAY_' + label);
const accepted = new Set(['chatgpt','antigravity']);
const eventKinds = new Set(['pull_request','issue_comment']);
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ID = /^[A-Za-z0-9._:-]{8,160}$/;

export async function replayHistoricalGithubEvents({
  journalPath, outputRoot, maxEvents=500, selfIds=[], selfLogins=[],
}={}) {
  if (!path.isAbsolute(journalPath || '') || !path.isAbsolute(outputRoot || '') ||
      journalPath.startsWith(outputRoot + path.sep) ||
      outputRoot.startsWith(path.dirname(journalPath) + path.sep) ||
      !Number.isSafeInteger(maxEvents) || maxEvents<1 || maxEvents>10000)
    throw fail('CONFIG_DENIED');
  // Historical data is taken from the existing authenticated Bridge
  // metadata-only journal. A replay never establishes *current* PR evidence.
  const journal=await fs.lstat(journalPath);
  if (!journal.isFile() || journal.isSymbolicLink() ||
      (journal.mode & 0o077) || journal.uid!==process.getuid())
    throw fail('PRIVATE_JOURNAL_REQUIRED');
  await fs.mkdir(outputRoot,{recursive:true,mode:0o700});
  const target=await fs.lstat(outputRoot);
  if (!target.isDirectory() || target.isSymbolicLink() ||
      target.uid!==process.getuid() || (target.mode & 0o077))
    throw fail('PRIVATE_OUTPUT_REQUIRED');
  const counts={examined:0,recorded:0,duplicates:0,skipped:0,invalid:0,
    decisions:{ignore:0,defer:0,dispatch:0,needs_human_review:0}};
  const reader=readline.createInterface({input:createReadStream(journalPath,{
    encoding:'utf8',highWaterMark:16384,
  }),crlfDelay:Infinity});
  try {
    for await (const line of reader) {
      if (counts.examined>=maxEvents) break;
      counts.examined++;
      if (Buffer.byteLength(line)>16000) {counts.invalid++;continue;}
      let original;
      try { original=JSON.parse(line); } catch {counts.invalid++;continue;}
      if (!original || !eventKinds.has(original.event) ||
          !accepted.has(original.source) ||
          !ID.test(original.delivery || '') ||
          !REPO.test(original.repository || '') ||
          !Number.isSafeInteger(original.number) || original.number<1 ||
          !Number.isSafeInteger(original.installationId) ||
          original.installationId<1) {counts.skipped++;continue;}
      try {
        const event=normalizeVerifiedGithubEvent({
          delivery:original.delivery,event:original.event,action:original.action,
          repository:original.repository,number:original.number,
          headSha:SHA.test(original.headSha || '') ? original.headSha : null,
          installationId:original.installationId,
          actorId:original.actorId,actorLogin:original.actorLogin,
          author:original.author,authorType:original.authorType,
          // Older Bridge metadata journals lack verified PR authorship.
          // Do not guess it from the event sender.
          prAuthorLogin:null,
        },original.source);
        const classification=classifyEventIntelligence(event,{selfIds,selfLogins});
        const receipt=await recordEventIntelligenceShadow(outputRoot,event,classification);
        if (receipt.duplicate) counts.duplicates++;
        else {counts.recorded++;counts.decisions[classification.decision]++;}
      } catch { counts.invalid++; }
    }
  } finally { reader.close(); }
  return Object.freeze(counts);
}

export async function summarizeShadowDecisionAgreement({outputRoot,maxFiles=10000}={}) {
  if (!path.isAbsolute(outputRoot || '') || !Number.isSafeInteger(maxFiles) ||
      maxFiles<1 || maxFiles>100000) throw fail('CONFIG_DENIED');
  const directory=path.join(outputRoot,'event-intelligence','model-decisions');
  const metrics={examined:0,classified:0,unavailable:0,agree:0,disagree:0,invalid:0,
    decisions:{ignore:0,defer:0,dispatch:0,needs_human_review:0}};
  let iter;
  try {iter=await fs.opendir(directory);} catch(e) {
    if(e.code==='ENOENT') return metrics;
    throw e;
  }
  try {
    for await(const entry of iter) {
      if(metrics.examined>=maxFiles) break;
      if(!/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      metrics.examined++;
      try{
        const file=path.join(directory,entry.name);
        const stat=await fs.lstat(file);
        if(!stat.isFile() || stat.isSymbolicLink() ||
            stat.uid!==process.getuid() || (stat.mode & 0o077) ||
            stat.size>16000) throw fail('INVALID_RECEIPT');
        const row=JSON.parse(await fs.readFile(file,'utf8'));
        if(row.advisory!==true || row.dispatched!==false ||
            !['classified','inference_unavailable'].includes(row.state))
          throw fail('INVALID_RECEIPT');
        if(row.state==='inference_unavailable') {metrics.unavailable++;continue;}
        const decision=row.modelDecision?.decision;
        if(!(decision in metrics.decisions) || typeof row.agreement!=='boolean')
          throw fail('INVALID_RECEIPT');
        metrics.classified++;
        metrics.decisions[decision]++;
        if(row.agreement) metrics.agree++; else metrics.disagree++;
      } catch {metrics.invalid++;}
    }
  } finally {await iter.close().catch(()=>{});}
  return metrics;
}
