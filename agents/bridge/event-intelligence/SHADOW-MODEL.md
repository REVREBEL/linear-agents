# ABR-18 M1: model-assisted shadow triage

Source: the EventIntelligence v2 research blueprint and the existing metadata-only
ABR-18 authenticated shadow intake. This implementation **does not** activate
or change GitHub/Linear dispatch, admission, or reviewer authority.

The existing Bridge webhook writes immutable metadata to
`$JOBS_DIR/event-intelligence/shadow` only when
`EVENT_INTELLIGENCE_MODE=shadow`. A **separate operator-owned, offline**
runner reads those private receipts and writes independent decisions to
`$JOBS_DIR/event-intelligence/model-decisions`.

The classifier is pinned to OpenRouter's
`google/gemma-4-26b-a4b-it:free` as specified in the blueprint. The model
receives only the bounded normalized shadow metadata: no raw webhook text,
credentials, PR diffs, user prompt context, or publication authority.
It returns a validated advisory JSON decision. It cannot launch agents or
override deterministic policy. Errors are saved as `inference_unavailable`
with no secrets or error bodies. Durable no-clobber receipts persist across
restarts, and original decision/delivery hashes are checked on re-read.

## Operator-only activation (not a production deployment)

The host must independently provision a *dedicated scoped* secret
`EVENT_INTELLIGENCE_OPENROUTER_API_KEY` and a private `JOBS_DIR`.
Only when the host deliberately sets `EVENT_INTELLIGENCE_MODE=shadow`
may the standalone runner execute:

`npm run event-intelligence:shadow:run`

Use `npm run event-intelligence:shadow:test` for deterministic local tests.
No live credential is included in this repository or in the test harness.

The optional Parallel Decisions fast-path, verified GitHub enrichments,
inbox handoff, and OpenCode reverse routing remain subsequent milestones.
This initial runner does not claim any of those are connected. Comparing
decisions against historical fixtures requires running the shadow batch
with authorized, previously captured event receipts.

Production execution requires operator-supplied service environment and
scheduled invocation; **no service or secret is automatically changed**.
