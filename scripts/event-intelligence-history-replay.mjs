#!/usr/bin/env node
// Explicit offline acceptance replay. No GitHub API, OAuth or agent launch.
import { replayHistoricalGithubEvents, summarizeShadowDecisionAgreement
} from '../integrations/event-intelligence-replay.mjs';

const journalPath=process.env.EVENT_INTELLIGENCE_HISTORICAL_JOURNAL;
const outputRoot=process.env.EVENT_INTELLIGENCE_REPLAY_ROOT;
if (!journalPath || !outputRoot || process.env.EVENT_INTELLIGENCE_MODE!=='shadow') {
  console.error('ABR-18 isolated replay configuration required');
  process.exitCode=2;
} else {
  try {
    const result=await replayHistoricalGithubEvents({
      journalPath,outputRoot,maxEvents:Number(process.env.EVENT_INTELLIGENCE_MAX_EVENTS||500),
    });
    const metrics=await summarizeShadowDecisionAgreement({outputRoot});
    console.log(JSON.stringify({replay:result,model:metrics}));
  } catch {
    console.error('ABR-18 offline replay failed (see protected host diagnostics)');
    process.exitCode=1;
  }
}
