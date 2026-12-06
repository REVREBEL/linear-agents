#!/usr/bin/env node
// Independent, offline, read-only scorecard. Never invent historical labels.
import {evaluateLabeledShadowQuality} from '../integrations/event-intelligence-quality.mjs';

const outputRoot=process.env.EVENT_INTELLIGENCE_REPLAY_ROOT;
const labelPath=process.env.EVENT_INTELLIGENCE_VERIFIED_LABEL_FILE||null;
if(process.env.EVENT_INTELLIGENCE_MODE!=='shadow'||!outputRoot) {
  console.error('ABR-18 isolated quality report requires shadow mode and replay root');
  process.exitCode=2;
} else {
  try{
    console.log(JSON.stringify(await evaluateLabeledShadowQuality({
      outputRoot,labelPath,
    })));
  }catch{
    console.error('ABR-18 quality evaluation failed: check private label/receipt inputs');
    process.exitCode=1;
  }
}
