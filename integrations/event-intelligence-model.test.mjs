import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeVerifiedGithubEvent, classifyEventIntelligence,
  recordEventIntelligenceShadow } from './event-intelligence.mjs';
import { createOpenRouterTriageClient, evaluateEventIntelligenceShadow
} from './event-intelligence-model.mjs';

const result = {decision:'dispatch', intent:'initial_pr_review',
  priority:'normal', confidence:0.92, reason:'An unreviewed PR',
  evidenceRefs:['verified-new-head']};

async function fixture(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abr18-model-'));
  try {
    const event = normalizeVerifiedGithubEvent({
      delivery:'abr18-delivery-test-0001', event:'pull_request', action:'opened',
      repository:'REVREBEL/linear-agents', number:297,
      headSha:'a'.repeat(40), installationId:42,
      actorLogin:'coding-agent',prAuthorLogin:'coding-agent',
    }, 'chatgpt');
    const record = await recordEventIntelligenceShadow(root,event,
      classifyEventIntelligence(event));
    await fn(root,record);
  } finally { await fs.rm(root, {recursive:true,force:true}); }
}

test('OpenRouter triage client sends only bounded schema-safe metadata', async () => {
  let calls=0;
  const client=createOpenRouterTriageClient({
    apiKey:'fixture-secret-123456789',
    fetchImpl:async (url,options) => {
      calls++;
      assert.equal(url,'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(options.redirect,'error');
      assert.equal(options.headers.Authorization,'Bearer fixture-secret-123456789');
      assert.equal(JSON.parse(options.body).model,'google/gemma-4-26b-a4b-it:free');
      return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(result)}}]}));
    },
  });
  assert.equal((await client.classify({provider:'github'})).decision,'dispatch');
  assert.equal(calls,1);
  assert.equal(client.modelId,'google/gemma-4-26b-a4b-it:free');
});

test('invalid output, provider errors and prompt instructions never gain authority', async () => {
  for (const payload of [
    {decision:'dispatch', intent:'incorrect', priority:'critical',
      confidence:1, reason:'do work', evidenceRefs:[]},
    {...result, confidence:18},
    {...result, authorization:true, decision:'execute'},
  ]) {
    const client=createOpenRouterTriageClient({
      apiKey:'fixture-secret-123456789',
      fetchImpl:async()=>new Response(JSON.stringify({
        choices:[{message:{content:JSON.stringify(payload)}}],
      })),
    });
    await assert.rejects(client.classify({eventType:'pull_request.opened'}),
      /INFERENCE_UNAVAILABLE/);
  }
  const client=createOpenRouterTriageClient({
    apiKey:'fixture-secret-123456789',
    fetchImpl:async()=>new Response('unauthorized',{status:401}),
  });
  await assert.rejects(client.classify({}),/INFERENCE_UNAVAILABLE/);
  assert.throws(()=>createOpenRouterTriageClient({apiKey:'a'}),
    /CONFIG_DENIED/);
});

test('shadow batch persists independent immutable advisory model decisions and deduplicates', async () =>
  fixture(async (root,source) => {
    let count=0;
    const client={modelId:'test-fixture',classify:async()=>{
      count++; return result;
    }};
    assert.deepEqual(await evaluateEventIntelligenceShadow({jobsDir:root,client}),
      {processed:1,duplicates:0,unavailable:0});
    const out=path.join(root,'event-intelligence','model-decisions',
      path.basename(source.path));
    const saved=JSON.parse(await fs.readFile(out,'utf8'));
    assert.equal(saved.state,'classified');
    assert.equal(saved.modelDecision.decision,'dispatch');
    assert.equal(saved.deterministicDecision,'defer');
    assert.equal(saved.agreement,false);
    assert.equal(saved.dispatched,false);
    assert.equal(saved.advisory,true);
    assert.equal((await fs.stat(out)).mode&0o777,0o600);
    assert.deepEqual(await evaluateEventIntelligenceShadow({jobsDir:root,client}),
      {processed:0,duplicates:1,unavailable:0});
    assert.equal(count,1);
  }));

test('provider outage persists fail-closed diagnostic without retry or agent launch', async () =>
  fixture(async (root,source)=>{
    const client={classify:async()=>{throw Error('secret-provider-error');}};
    assert.deepEqual(await evaluateEventIntelligenceShadow({jobsDir:root,client}),
      {processed:1,duplicates:0,unavailable:1});
    const stored=await fs.readFile(path.join(root,'event-intelligence',
      'model-decisions',path.basename(source.path)),'utf8');
    assert.equal(stored.includes('secret-provider-error'),false);
    const receipt=JSON.parse(stored);
    assert.equal(receipt.state,'inference_unavailable');
    assert.equal(receipt.modelDecision,null);
    assert.equal(receipt.dispatched,false);
  }));

test('modified source receipt cannot silently overwrite a prior classification', async () =>
  fixture(async (root,source)=>{
    const client={classify:async()=>result};
    await evaluateEventIntelligenceShadow({jobsDir:root,client});
    const changed=JSON.parse(await fs.readFile(source.path,'utf8'));
    changed.contentHash='b'.repeat(64);
    await fs.writeFile(source.path,JSON.stringify(changed)+'\n',{mode:0o600});
    await assert.rejects(evaluateEventIntelligenceShadow({jobsDir:root,client}),
      /MODEL_RECEIPT_COLLISION/);
  }));
