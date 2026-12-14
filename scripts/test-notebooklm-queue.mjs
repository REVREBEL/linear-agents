import test from 'node:test';
import assert from 'node:assert/strict';
import {dispatchChatgptCliAgent} from '../jobs/dispatch/chatgpt-cli-dispatch.mjs';
import {dispatchAntigravityAgent} from '../jobs/dispatch/antigravity-dispatch.mjs';
test('ChatGPT capability is minted at actual queue execution', async () => {
  let queued, minted=0, launched=0;
  dispatchChatgptCliAgent({job:{},workspace:'/workspace',jobKey:'chatgpt-cli:1',
    enqueueChatgptHandoff:run=>{queued=run;return Promise.resolve();},
    notebookLmCapabilities:{issue:async()=>{minted++;return {token:'test'};}},
    startChatgptOpenCode:async(...args)=>{assert.equal(args[4],'test');launched++;},jobStore:{}});
  assert.equal(minted,0); await queued();assert.equal(minted,1);assert.equal(launched,1);
});
test('Antigravity mints after conversation recovery inside queue', async () => {
  let queued,minted=0,launched=0,recovered=false;
  dispatchAntigravityAgent({job:{},route:{},filename:'/task',workspace:'/workspace',jobKey:'antigravity:1',
    agySessionQueue:{enqueue:(_key,run)=>{queued=run;return Promise.resolve();}},
    extractAgentSessionId:()=> 'session',recordResumedConversation:async()=>{recovered=true;},
    notebookLmCapabilities:{issue:async()=>{assert.ok(recovered);minted++;return {token:'test'};}},
    startAntigravity:async(...args)=>{assert.equal(args[7],'test');launched++;},jobStore:{},issueRecoveryEnabled:false});
  assert.equal(minted,0);await queued();assert.equal(minted,1);assert.equal(launched,1);
});
