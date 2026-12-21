# Canonical bridge server

`agent-bridge-runtime.mjs` owns the HTTP listener, `/jobs` authorization, server startup, agent runtime wiring and the job root anchored to the original loader location. `http-helpers.mjs` owns protocol utilities; `http-route-composition.mjs` owns non-job ingress order.

For the ABR-119 Ubuntu deployment, the import-only loader is `/opt/services/agent-bridge/linear-agent-bridge/agent-bridge.mjs` and the dedicated locked runtime identity is `agent-bridge`. Mutable job-state is rooted at `/opt/state/services/agent-bridge/linear-agent-bridge`, not the immutable code tree. For the reviewed ABR-119 service, systemd uses `Type=notify` and
`NotifyAccess=all`. The short-lived root-owned 1Password resolver launches
a precisely allowlisted, non-root Node worker, which applies
`PR_SET_NO_NEW_PRIVS` and sends its actual PID through
`systemd-notify --ready --pid=<listener-pid>` only after binding. The
`NOTIFY_SOCKET` environment variable is then cleared so agent subprocesses
cannot reuse the readiness socket. The verified-memory authority can pin the
worker PID and exact release; it must never pin the resolver supervisor.

The stable systemd/LaunchAgent path `linear-agent-bridge/agent-bridge.mjs` is a thin import-only loader. The canonical runtime explicitly derives `PROJECT_DIR` from that loader's location so `linear-jobs/`, routing files and CLI agent scripts are not relocated. No duplicate server listener or state authority is permitted.

## Local-only MCP relay design exercise (ABR-94)

`mcp-relay/index.mjs` is a test-only, independently authored, authenticated **localhost listener**, paired with a read-only host WebSocket fixture. It is not imported by `agent-bridge-runtime.mjs`, registered under `/jobs`, exposed through Cloudflare, or installed by systemd. The [relay README](mcp-relay/README.md) and [source audit](../../docs/audits/mcp/README.md) establish strict tool restrictions and future ABR-95 OAuth/transport ownership. `jobs/persistence/job-store.mjs` stays the sole Linear task ledger.

## ABR-132 — authenticated NotebookLM agent relay

The production NotebookLM relay is a separate socket-activated systemd service
at `/run/notebooklm-relay/mcp.sock`; it is not mounted on the Bridge
`/jobs` listener. The local notebooklm-py upstream remains at
`127.0.0.1:9420/mcp`, restricted by a dedicated host firewall table to the relay
identity and root. A separate authority owns capability records and validates
signed issuance; the relay checks current Registry v2 grants, active job
admission and tenant notebook scope on every call. Sessions remain bound to
their originating agent/job/session/tenant/worker.

Only approved local Antigravity, ChatGPT CLI and Gemini jobs can receive
capabilities. Gemini Warp remains unaffected. The flag
`BRIDGE_NOTEBOOKLM_MCP_ENABLED` defaults off. Source merge alone does not
deploy or activate the relay. See [the relay contract](mcp-relay/README.md)
and `scripts/linux/install-notebooklm-relay.sh`.

## ABR-17 M4 — Managed submission selection

`BRIDGE_MANAGED_SUBMISSION_ENABLED=true` requires the protected Linux host binding at /etc/agent-bridge/managed-submission-host.mjs before starting the existing HTTP runtime. For AGY, Trae and chatgpt-cli, authenticated /jobs enters managed admission, not legacy dispatch; unapproved Mac routes are denied. No public submission endpoint. Default off preserves the legacy runtime. The host binding and operational enablement are M5 gates.

Legacy AGY quota retry recovery remains per-record, independent of managed submission enablement. Managed waiting-quota records never resume via the legacy timer; both startup and timer execution use the same predicate.

## ABR-17 M5 — Managed startup gate

The managed flag also requires successful strict non-root sandbox probe, clean release identity and root-owned host verifyActivation approval. Existing default-off operation remains unchanged. Offline recovery needs an inactive service, verified quiescence and a held exclusive lease.

## M13 memory source integration

`BRIDGE_VERIFIED_MEMORY_ENABLED=true` opts into the reviewed root-owned **non-credential** host-client binding. Missing/untrusted binding fails startup rather than falling back to an agent-writable source, while the unset/default-off flag preserves existing service behavior. Only the existing local task-preparation and authenticated issue-completion handlers consume the client; no root credentials or DB write access enter the bridge process. The host service, separate OS access boundary and M12 rollout are M14 gates. See [M13 contract](../../docs/ABR59_VERIFIED_MEMORY_LIFECYCLE.md).

## ABR-59 M14 — protected root-memory boundary

The proposed root-owned client is loaded only through the existing opt-in Bridge feature after separately approved deployment. A Linux AF_UNIX service authenticates the exact systemd Bridge process rather than trusting the shared coding-agent uid. Neither the existing HTTP server nor its agent children obtain root credentials, database write roles or a generic privileged command. Source merge alone never activates the service. See [M14](../../docs/ABR59_M14_ACTIVATION.md).

## ABR-59 M14 — immutable source / writable job-state split (historical layout)

The `BRIDGE_RUNTIME_PROJECT_DIR` environment variable is reserved for the
operator-owned systemd launcher. The Bridge imports reviewed JS from
the historical immutable `/var/lib/bridge-runtime` Git release, while job-state files,
agent workspaces, routing and CLIs used the previous writable
`/home/bridge/agent-bridge/linear-agent-bridge` runtime. **ABR-119 supersedes both Ubuntu paths:** code is deployed under `/opt/services/agent-bridge` and mutable state under `/opt/state/services/agent-bridge/linear-agent-bridge`; its production user is `agent-bridge`.
The override defaults to the source directory for existing development and
legacy production launches and rejects relative, traversing and malformed
paths. See [sealed deployment](../../docs/ABR59_M14_ACTIVATION.md).

The M5 managed-submission source approval continues to verify the separately
sealed Git checkout from SOURCE_PROJECT_DIR, **not** BRIDGE_RUNTIME_PROJECT_DIR.
Only job-state, agent workspaces and mutable routing use the runtime override.

For sealed launches, executable Antigravity `run_agent.py` and the GitHub
shortcut handoff script resolve from `SOURCE_PROJECT_DIR`, never from the
agent-writable runtime checkout. Any historical `RUN_AGENT_PATH` override is
ignored for the sealed runtime. Shortcut subprocesses receive a minimal
environment without Bridge OAuth, API or shared-secret variables. Existing
development launches preserve their previous path overrides.

## ABR-18 Phase 2A — private no-prompt notification intake

`http-route-composition.mjs` checks the optional
`POST /event-intelligence/intake` handler **after diagnostics and before**
the existing GitHub/Trae/review callbacks. This path is not a job
admission route and never invokes an agent or review dispatcher.
It is enabled only with `EVENT_INTELLIGENCE_MODE=shadow` and the
separate, reviewer-only `EVENT_INTELLIGENCE_INTAKE_TOKEN` (32+ characters)
from the protected Bridge environment; the general `BRIDGE_SHARED_SECRET`
that authorizes coding jobs does not grant access.

The route verifies the precise `linear-chatgpt-agent` identity,
validates bounded, typed metadata and fsyncs the private intake record
before returning a durable 202. Its response explicitly reports
`dispatchStatus:not_started` and `reviewLaunchStatus:not_started`,
so an accepted notification is not mistaken for a launched or finished
review. Default `off` preserves existing route ordering and behavior.
The approved source is not auto-deployed or activated by merging.

## ABR-135 — reviewer memory opt-in

`CHATGPT_REVIEW_MEMORY_ENABLED=true` requires inbox mode, the existing
protected verified-memory client, configured human Linear user UUID and
GitHub login, and isolated reviewer credentials. In production the reviewed
1Password launcher passes the two optional credentials on a sealed inherited
descriptor; the server consumes it before handling requests and never
passes the tokens to coding children. Explicit inbox-only code-review
routing needs no conversation URL and never starts browser handoff. The
coding role and historic review modes remain independent. When reviewer
memory is enabled, legacy browser routes are strictly excluded; managed
inbox consumers can still support the feature-off legacy route.
