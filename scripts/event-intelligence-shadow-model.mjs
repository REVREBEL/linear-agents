#!/usr/bin/env node
// Operator-owned periodic job; never a webhook handler or agent launcher.
import { createOpenRouterTriageClient, evaluateEventIntelligenceShadow
} from '../integrations/event-intelligence-model.mjs';

const jobsDir = process.env.JOBS_DIR;
const key = process.env.OPENROUTER_API_KEY;
const batchLimit = Number(process.env.EVENT_INTELLIGENCE_SHADOW_LIMIT || 1);
if (process.env.EVENT_INTELLIGENCE_MODE !== 'shadow' || !jobsDir || !key) {
  console.error('ABR-18 shadow model runner is not configured');
  process.exitCode = 2;
} else {
  try {
    const summary = await evaluateEventIntelligenceShadow({
      jobsDir, client:createOpenRouterTriageClient({apiKey:key}),
      limit:batchLimit,
    });
    console.log(JSON.stringify(summary));
  } catch {
    console.error('ABR-18 shadow model evaluation failed');
    process.exitCode = 1;
  }
}
