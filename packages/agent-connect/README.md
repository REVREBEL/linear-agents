# Agent-Connect: host-local agent conversation router

Canonical source: `packages/agent-connect` in REVREBEL/linear-agents.
Mac proof of concept was imported without rewriting the existing route ledger
or CLI adapter contracts. The code runs on Node.js on macOS and Ubuntu.

## Responsibilities

Agent-Connect routes session messages and conversation events locally. Agent
Bridge remains the only owner of Linear jobs, GitHub PR state, authorization,
verified review evidence, merging, and task closeout.

The `chatgbt` adapter defaults to the local macOS ChatGPT CLI. On Ubuntu,
`CHATGPT_TRANSPORT=ssh` routes to macOS over a preapproved SSH host alias and
fixed endpoint. The SSH receiver invokes the existing macOS CLI adapter; it
does not expose a general shell or listen on an unauthenticated TCP port.

## Ubuntu configuration

Deployment target (ABR-119): immutable code at `/opt/services/agent-connect`
and durable routes at `CHAT_DIR=/opt/state/services/agent-connect`.
Use an operator-controlled reference template and 1Password Connect via
`op run`; keep the bootstrap token in the protected service environment,
not in the route state directory. Configure:

- `CHATGPT_TRANSPORT=ssh`
- `AGENT_CONNECT_SSH_HOST=macos`
- `AGENT_CONNECT_REMOTE_NODE=/usr/local/bin/node`
- `AGENT_CONNECT_REMOTE_ENTRY=/Users/garystringham/.local/share/agent-connect/transport/ssh-receiver.mjs`
- `OPENCODE_BIN=/opt/bin/opencode`
- `OC_SERVER_URL=http://127.0.0.1:4097`
- `CH_SERVER_URL=http://127.0.0.1:4097`

The host OpenCode API requires separate authorized credentials. Open Design
uses `OD_DAEMON_URL` and Linux-compatible `OD_BIN`, `OD_CLI`, and
`OD_DATA_DIR`; do not bootstrap the macOS .app on Linux. Missing adapters
should fail as unavailable rather than silently dispatch somewhere else.

Every remote GPT send requires a pinned conversation UUID. The Mac default
conversation is never implicitly reused between Ubuntu jobs. The coding and
reviewer sessions must be separately configured and independently authorized.

The host's existing SSH configuration and known-host identity are respected.
A remote `ping` checks transport without invoking ChatGPT. A `send` call
uses a strict JSON envelope and bounded stdin/stdout. The macOS receiver
persists each request ID's result; repeat IDs replay the same completed
reply, while in-progress/uncertain outcomes fail closed. No automatic
unknown-outcome retry is performed.

## Operations and acceptance

- `node --test test/*.test.mjs`: baseline and transport contract.
- `CHAT_DIR=... node router/cli-router.mjs routes --json`: inspect route state.
- `systemctl status agent-connect.service`: local event watcher.

Service installation must not enable managed GitHub submission or PR merge;
those are separate Agent Bridge acceptance milestones. Mac's existing
router, conversation sessions, and paths stay in place.

## M4 Bridge host dispatch boundary (ABR-106)

`bridge/host-dispatch.mjs` exports an **injected**, trust-bound local dispatch
library, not a user-facing CLI or network endpoint. The real Bridge must supply
independently verified admission, fixed job/agent/session/tenant/repository/host
identity, expiry, and an approved adapter implementation. The request's text
cannot authorize job execution, PR publication, merge, memory promotion, or
Linear transitions.

The bridge identity is rechecked against the canonical ledger before the host
adapter can send. The host journal uses per-request atomic `mkdir` admission
and restrictive files, with durable accepted/running/completed/uncertain states.
Completed identical requests return the prior bounded response; collisions,
concurrent/unfinished requests, and unknown effects fail closed. Replaying a
different request ID must **not** be used to bypass a disputed outcome.

Deployment is independent of activation. CI tests inject fake grants and
provider replies. A real connection still requires an operator-controlled
Bridge admission verifier, service-identity credentials and process confinement
and the M4/M5/M6 acceptance checks. This package does not replace the existing
submission outbox, reviewer inbox, or issue-completion authority.

The restricted `bridge/local-agent-sender.mjs` binds only registered
OpenCode/OpenChamber/Open Design/ChatGPT adapters and pins the independently authorized
native conversation identifier before invoking each adapter. The Linear
agent session ID and native conversation identifier are never conflated. Remote GPT calls require the
existing Ubuntu-to-Mac SSH transport; local saved default conversation IDs are
never used for Bridge-scoped messages.

## Cross-process route-index consistency

All route-index mutations (`startRoute`, `linkRoute`, `updateRouteTurn`,
and `closeRoute`) serialize the entire read–modify–write transaction with
a filesystem-exclusive `routes.json.lock` directory. This works across
independent Node processes sharing the same local route directory, rather
than only within one process. The durable index is written to a UUID-named,
exclusive-mode temporary file before atomic rename, and log appends occur
while holding the same lock. Route IDs also use UUIDs.

Lock acquisition waits up to 20 seconds and fails closed when an abandoned
or contended lock cannot be safely resolved. The implementation never steals
an existing lock; an operator should inspect its `owner.json` rather than
unconditionally delete it. `routes.jsonl` remains an event log rather than
a transactional database with the index. A storage error between the index
rename and log append requires reconciliation.

`route-store-concurrency.test.mjs` exercises concurrent same-process and
cross-process creation/link/update/close operations with separate source
conversation IDs and verifies there are no lost updates, duplicate route
IDs, index/log omissions or leftover transient files on success.

## ABR-106 review hardening — protected, opt-in Bridge dispatch

The trusted Bridge verifier binds `jobKey`, immutable `operationId`,
`organizationId`, repository root/branch, agent, issue, session and host.
An active canonical job is checked before the provider call; the provider
cannot mint its own job authorization or transition GitHub/Linear state.

Host state roots must be owned by the service account and mode 0700. Each
dispatch writes durable, directory-synced accepted/running/completed/uncertain
records before or after provider effects. Separate, durable operation claims
prevent retries under a different request ID, while provider-conversation
locks prevent concurrent turns. Unknown effects fail closed.

Bridge-scoped adapter calls disable ambiguous Open Design retries, apply a
finite deadline and cancellation signal, and forward correlation IDs across
the Ubuntu SSH transport. The Mac receiver persists and syncs completed
results and supports a read-only `lookup` for an existing request ID.
Remote SSH payload sizes are checked before dispatch claims are created.

Response directories are mode 0700, with reply files mode 0600. The durable
store bounds response sizes and total claims; `compactCompletedResponses`
can remove old successful response text while retaining idempotency claims.
A compacted response cannot be automatically replayed.

The production Bridge and host-specific provider credentials remain subject
to separate acceptance. No GitHub merging or Linear state changes are
authorized by these source adapters.
