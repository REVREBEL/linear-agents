#!/usr/bin/env node
// Operator-owned periodic job; never a webhook handler or agent launcher.
import { createOpenRouterTriageClient, evaluateEventIntelligenceShadow
} from '../integrations/event-intelligence-model.mjs';

const jobsDir = process.env.JOBS_DIR;
const key = process.env.EVENT_INTELLIGENCE_OPENROUTER_API_KEY;
if (process.env.EVENT_INTELLIGENCE_MODE !== 'shadow' || !jobsDir || !key) {
  console.error('ABR-18 shadow model runner is not configured');
  process.exitCode = 2;
} else {
  try {
    const summary = await evaluateEventIntelligenceShadow({
      jobsDir, client:createOpenRouterTriageClient({apiKey:key}),
    });
    console.log(JSON.stringify(summary));
  } catch {
    console.error('ABR-18 shadow model evaluation failed');
    process.exitCode = 1;
  }
}
