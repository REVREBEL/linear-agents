# Gemini Worker

This is the Cloudflare edge Worker for the Gemini agent in the REVREBEL Agent Bridge.

The service name remains `linear-gemini-agent`, with the existing `LINEAR_DATA` KV binding and `DELIVERY_COORDINATOR` Durable Object. Moving this source folder does not change the deployed Worker, OAuth application, hostnames or bridge routing.

Use the repository root commands to configure and test this Worker:

```bash
npm ci
npm run registry:validate
npm run types -- gemini
npm run typecheck
npm run test:reliability
```

The registry in `agents/registry.json` determines the physical Worker directory. `scripts/with-env.sh` and `scripts/render-wrangler.mjs` generate untracked deployment configuration from the trusted local environment. Do not commit KV namespace IDs, credentials, tokens, or generated runtime files.

A deployment requires a separate authorization; moving folders and passing tests do not authorize production changes.

## Delivery maintenance

Set Worker DELIVERY_MODE to active to enable dispatch; paused (default) and disabled return 503 without scheduling retries and cancel alarms on invocation. Pending records remain intact until reactivation via a new authenticated webhook. Active processing archives expired or exhausted records under dead: after at most five attempts or 30 minutes, respects a one-minute circuit cooldown after upstream 5xx, and selects due records across all pages. Archived payloads are retained for operator review, not automatically replayed.
