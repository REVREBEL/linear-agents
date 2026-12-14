---
context:
  id: repo.jobs
  version: 1
  title: Job admission, dispatch and lifecycle
  topics: [jobs, admission, dispatch, lifecycle]
  requires: [repo.bridge]
  applies_to: ["jobs/**"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

# Job system

`admission/` validates and deduplicates deliveries. `dispatch/` contains provider-specific adapters. `preparation/` writes canonical task payloads. `lifecycle/` tracks process and progress. `persistence/` owns atomic durable ledger semantics. Previous flat `jobs/*.mjs` module paths are compatibility re-exports; use canonical imports in new code. The runtime `linear-jobs/` folder is not inside this source tree.

## Local preparation contract

Local preparation requires a non-empty direct task before memory context can be added. Its prompt retains approved, exact-scope Factory Brain and verified recovery context when optional signed M14 recall is unavailable; successful recall is lower-trust reference only. Task filenames include a full SHA-256 digest of the canonical agent/delivery key so sanitized delivery IDs cannot overwrite one another. See the [preparation owner README](preparation/README.md) for prompt ordering, scope checks, ledger-path handling and regression coverage.

## ABR-17 submission effects

`persistence/submission-outbox.mjs` provides the transactional effect journal under the canonical job-state directory. Admission remains owned by the existing job-store, never the journal.


## Mock Agent runtime boundary

Mock Agent does not execute a local coding process and does not use repository task preparation or the local-agent memory checkpoint lifecycle. Its task envelope is stored with mode `0600` under the canonical runtime `linear-jobs/mock/<safeJobId>.json` path, outside the repository workspace. The operator scripts `mock-agent-submit.mjs` and `mock-agent-end.mjs` consume that job file. Linear API actions use the Mock Worker OAuth installation; no local `MOCK_LINEAR_API_KEY` is persisted. The completion callback is restricted to `https://linear-mock.revrebel.io/complete`.

## ABR-132 NotebookLM session capability

For approved local Bridge agents (antigravity, chatgpt-cli, gemini), local
preparation persists the authenticated Linear organization and agent-session
IDs in the canonical job ledger. When BRIDGE_NOTEBOOKLM_MCP_ENABLED=true, the
Bridge issues one opaque NotebookLM capability after the job enters launching.
Only its SHA-256 digest and immutable job/session/tenant/worker binding are
stored in the ledger; the bearer is passed only to that agent process as
NOTEBOOKLM_MCP_TOKEN. Job-state transitions out of launching/running and
startup reconciliation revoke the capability. The relay re-reads the
canonical ledger on every request, so a copied token cannot be rebound to a
different session, tenant, agent, worker, or job. See the MCP relay owner
README at ../bridge/server/mcp-relay/README.md.
