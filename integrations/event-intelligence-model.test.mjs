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

const allowedInput = {
  provider:'github',eventType:'pull_request.opened',
  target:{repository:'REVREBEL/linear-agents',prNumber:298,headSha:'a'.repeat(40)},
  actorLogin:'author',deterministicDecision:'defer',
  deterministicIntent:'initial_pr_review',deterministicReason:'await-verified-ci',
  semanticWorkKey:null,
};
const summary = (processed=0,duplicates=0,unavailable=0,invalid=0) =>
  ({processed,duplicates,unavailable,invalid});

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
  assert.equal((await client.classify(allowedInput)).decision,'dispatch');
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
    await assert.rejects(client.classify(allowedInput),
      /PERMANENT_SCHEMA_FAILURE/);
  }
  const client=createOpenRouterTriageClient({
    apiKey:'fixture-secret-123456789',
    fetchImpl:async()=>new Response('unauthorized',{status:401}),
  });
  await assert.rejects(client.classify(allowedInput),/PERMANENT_PROVIDER_FAILURE/);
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
      summary(1));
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
    const before=await fs.readFile(out);
    assert.deepEqual(await evaluateEventIntelligenceShadow({jobsDir:root,client}),
      summary());
    assert.deepEqual(await fs.readFile(out),before);
    assert.equal(await fs.stat(path.join(root,'event-intelligence','shadow-archive',
      'shadow',path.basename(source.path))).then(()=>true),true);
    assert.equal(count,1);
  }));

test('transient outage is logged once per batch and subsequent runs recover', async () =>
  fixture(async (root,source)=>{
    let calls=0;
    const client={classify:async()=>{
      calls++;
      if (calls===1) throw Error('EVENT_INTELLIGENCE_MODEL_TRANSIENT_INFERENCE');
      return result;
    }};
    assert.deepEqual(await evaluateEventIntelligenceShadow({jobsDir:root,client}),
      summary(1,0,1));
    assert.equal(calls,1);
    const out=path.join(root,'event-intelligence','model-decisions',
      path.basename(source.path));
    await assert.rejects(fs.readFile(out),{code:'ENOENT'});
    assert.deepEqual(await evaluateEventIntelligenceShadow({jobsDir:root,client}),
      summary(1));
    assert.equal(calls,2);
    const receipt=JSON.parse(await fs.readFile(out,'utf8'));
    assert.equal(receipt.state,'classified');
    assert.equal(receipt.attemptCount,2);
    assert.equal(receipt.dispatched,false);
    assert.equal(JSON.stringify(receipt).includes('secret-provider-error'),false);
  }));

test('changed source before evaluation is rejected; malformed event does not block next', async () =>
  fixture(async (root,source)=>{
    const changed=JSON.parse(await fs.readFile(source.path,'utf8'));
    changed.contentHash='b'.repeat(64);
    await fs.writeFile(source.path,JSON.stringify(changed)+'\n',{mode:0o600});
    const newer={...changed,deliveryId:'another-delivery-0001'};
    const nextDir=path.dirname(source.path);
    // Restore source immutability before adding unrelated valid receipt.
    const event=normalizeVerifiedGithubEvent({
      delivery:'another-delivery-0001',event:'pull_request',action:'opened',
      repository:'REVREBEL/linear-agents',number:298,
      headSha:'b'.repeat(40),installationId:42,
      actorLogin:'coding-agent',prAuthorLogin:'coding-agent',
    },'chatgpt');
    await recordEventIntelligenceShadow(root,event,classifyEventIntelligence(event));
    let calls=0;
    const run=await evaluateEventIntelligenceShadow({
      jobsDir:root,client:{classify:async()=>{calls++;return result;}},limit:20,
    });
    assert.equal(run.invalid,1);
    assert.equal(run.processed,1);
    assert.equal(calls,1);
  }));

test('the model prompt excludes private sentinels and arbitrary context keys', async()=>{
  const sentinel='THIS_IS_A_PRIVATE_WEBHOOK_TOKEN_9ad9';
  let body;
  const client=createOpenRouterTriageClient({
    apiKey:'fixture-secret-123456789',
    fetchImpl:async(_url,opts)=>{
      body=opts.body;
      return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(result)}}]}));
    },
  });
  await client.classify({...allowedInput,secret:sentinel,promptContext:sentinel,
    rawPayload:{credential:sentinel},target:{...allowedInput.target,privateValue:sentinel}});
  assert.equal(body.includes(sentinel),false);
  assert.equal(body.includes('privateValue'),false);
});

test('bounded OpenRouter response streaming rejects oversized body before buffering',async()=>{
  const huge=new ReadableStream({start(c){
    c.enqueue(new Uint8Array(12000));
    c.enqueue(new Uint8Array(12000));
    c.close();
  }});
  const client=createOpenRouterTriageClient({
    apiKey:'fixture-secret-123456789',
    fetchImpl:async()=>new Response(huge),
  });
  await assert.rejects(client.classify(allowedInput),/PERMANENT_RESPONSE_TOO_LARGE/);
});

test('modified decision body is rejected even if source hash is unchanged',async()=>
  fixture(async(root,source)=>{
    const client={classify:async()=>result};
    await evaluateEventIntelligenceShadow({jobsDir:root,client});
    const out=path.join(root,'event-intelligence','model-decisions',path.basename(source.path));
    const saved=JSON.parse(await fs.readFile(out,'utf8'));
    saved.modelDecision.reason='modified';
    await fs.writeFile(out,JSON.stringify(saved)+'\n',{mode:0o600});
    // Reintroducing a source simulates a crashed archive cleanup after
    // publishing an immutable result.
    const archived=path.join(root,'event-intelligence','shadow-archive','shadow',
      path.basename(source.path));
    await fs.link(archived,source.path);
    await assert.rejects(evaluateEventIntelligenceShadow({jobsDir:root,client}),
      /MODEL_RECEIPT_COLLISION/);
  }));

test('provider failure is retried across runs but stops at an immutable cap',async()=>
  fixture(async(root,source)=>{
    let calls=0;
    const client={classify:async()=>{
      calls++;
      throw Error('EVENT_INTELLIGENCE_MODEL_TRANSIENT_INFERENCE');
    }};
    for(let i=1;i<=3;i++){
      const run=await evaluateEventIntelligenceShadow({jobsDir:root,client});
      assert.equal(run.unavailable,1);
      assert.equal(calls,i);
    }
    const out=path.join(root,'event-intelligence','model-decisions',path.basename(source.path));
    const receipt=JSON.parse(await fs.readFile(out,'utf8'));
    assert.equal(receipt.state,'inference_unavailable');
    assert.equal(receipt.errorCategory,'transient');
    assert.equal(receipt.attemptCount,3);
    await evaluateEventIntelligenceShadow({jobsDir:root,client});
    assert.equal(calls,3);
  }));

test('authenticated Linear intake receives model triage without a PR launch',async()=>{
  const {persistNoPromptIntake}=await import('./event-intelligence-intake.mjs');
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'abr18-linear-model-'));
  const digest='a'.repeat(64);
  const org='dcedfdda-3793-4c5f-aa63-703897e9618b';
  const issueId='1f982fb0-d74b-46d2-b7c9-d6d94e723937';
  try {
    const intake={
      schemaVersion:2,provider:'linear',eventType:'Linear.AppUserNotification',
      deliveryId:'event:'+digest,signedPayloadSha256:digest,
      workerIdentity:'linear-chatgpt-agent',organizationId:org,issueId,
      agentSessionId:null,hasPromptContext:false,
      prCandidate:{repository:'REVREBEL/linear-agents',number:298},
      verifiedIssue:{id:issueId,identifier:'ABR-18',organizationId:org,
        projectId:'ef1bf601-dfbb-467a-96bb-7388f5a67b8d',stateType:'started'},
    };
    await persistNoPromptIntake(root,intake);
    let context;
    const run=await evaluateEventIntelligenceShadow({
      jobsDir:root,client:{classify:async input=>{context=input;return result;}},
    });
    assert.deepEqual(run,summary(1));
    assert.equal(context.provider,'linear');
    assert.equal(context.target.issueId,issueId);
    assert.equal(context.target.prNumber,298);
    assert.equal(context.deterministicDecision,'defer');
    assert.equal(context.rawPayload,undefined);
    assert.equal(context.verifiedIssue,undefined);
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});

test('malformed source is archived to quarantine and never permanently blocks valid backlog',async()=>
  fixture(async(root,source)=>{
    await fs.writeFile(source.path,'{broken',{mode:0o600});
    const first=await evaluateEventIntelligenceShadow({
      jobsDir:root,client:{classify:async()=>result},
    });
    assert.equal(first.invalid,1);
    assert.equal(first.processed,0);
    const quarantine=path.join(root,'event-intelligence','shadow-quarantine',
      'shadow',path.basename(source.path));
    assert.equal(await fs.readFile(quarantine,'utf8'),'{broken');
    const next=await evaluateEventIntelligenceShadow({
      jobsDir:root,client:{classify:async()=>result},
    });
    assert.deepEqual(next,summary());
  }));

test('batch scan is bounded and does not retry same failing event within one run',async()=>
  fixture(async(root,source)=>{
    let calls=0;
    const client={classify:async()=>{calls++;
      throw Error('EVENT_INTELLIGENCE_MODEL_TRANSIENT_INFERENCE');
    }};
    assert.deepEqual(await evaluateEventIntelligenceShadow({
      jobsDir:root,client,limit:1,
    }),summary(1,0,1));
    assert.equal(calls,1);
  }));

test('HTTP 429 preserves rate-limit classification without leaking provider body',async()=>{
  const client=createOpenRouterTriageClient({
    apiKey:'fixture-secret-123456789',
    fetchImpl:async()=>new Response(
      JSON.stringify({error:{message:'do not expose private provider payload'}}),
      {status:429,headers:{'content-type':'application/json'}}),
  });
  await assert.rejects(client.classify(allowedInput),
    {message:'EVENT_INTELLIGENCE_MODEL_RATE_LIMITED'});
});

test('a provider rate limit stops the current batch after one durable attempt',async()=>
  fixture(async(root,first)=>{
    const next=normalizeVerifiedGithubEvent({
      delivery:'abr18-second-rate-limit-event',event:'pull_request',action:'opened',
      repository:'REVREBEL/linear-agents',number:299,
      headSha:'b'.repeat(40),installationId:42,
      actorLogin:'coding-agent',prAuthorLogin:'coding-agent',
    },'chatgpt');
    await recordEventIntelligenceShadow(root,next,classifyEventIntelligence(next));
    let calls=0;
    const result=await evaluateEventIntelligenceShadow({
      jobsDir:root,client:{classify:async()=>{
        calls++;throw Error('EVENT_INTELLIGENCE_MODEL_RATE_LIMITED');
      }},limit:20,
    });
    assert.deepEqual(result,{processed:1,duplicates:0,unavailable:1,
      invalid:0,rateLimited:true});
    assert.equal(calls,1);
    const remaining=await fs.readdir(path.join(root,'event-intelligence','shadow'));
    assert.equal(remaining.length,2);
    const attempts=path.join(root,'event-intelligence','model-attempts');
    const attemptsTotal=(await Promise.all(
      (await fs.readdir(attempts)).map(async name=>
        (await fs.readdir(path.join(attempts,name))).length)))
      .reduce((a,b)=>a+b,0);
    assert.equal(attemptsTotal,1);
  }));
