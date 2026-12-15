# NotebookLM MCP relay

The relay exposes the existing notebooklm-py Streamable HTTP service through a
separate authenticated, host-local Unix socket.

- Upstream: http://127.0.0.1:9420/mcp
- Relay: `/run/notebooklm-relay/mcp.sock`, path `/mcp/notebooklm`.
- Health: `curl --unix-socket /run/notebooklm-relay/mcp.sock http://localhost/health`.
- systemd owns the socket and its root-controlled parent. No TCP relay listener.
- No Cloudflare route or public ingress is configured.

## Runtime identities and data boundary

The Bridge does not write capability records directly. A dedicated
`notebooklm-authority` service owns `/opt/state/notebooklm-capabilities`
(`notebooklm-authority:notebooklm-capability`, mode 2750; records mode 0640).
It accepts capability issue, lookup and revocation requests over a private
Unix socket. The socket is accessible to the Bridge service identity, but each
request also requires an HMAC signature, timestamp and one-time nonce.

The Bridge receives the authority secret through an inherited memory-backed
file descriptor from the root privilege-drop wrapper. It reads and closes the
file descriptor before dispatching work; ordinary agent subprocesses do not
inherit the descriptor or secret. The authority service validates the signed
request against the approved Registry v2 worker identity, allowlist, job
state, session, tenant, issue, expiry and capability digest before writing.

The `notebooklm-relay` service identity belongs to
`notebooklm-capability` and receives read-only access to the capability store.
`agent-bridge` is deliberately excluded from that group and has no direct
filesystem write access. The Bridge systemd drop-in does not grant the store
as a writable path. The relay does not receive access to the private job
ledger, Bridge secrets, Google cookies, or the notebooklm-mcp service
environment.

The relay reads the deployed `agents/registry.json` to enforce each agent's
current NotebookLM tool allowlist. Capability records include the Bridge-issued
active job state. Terminal job state is persisted durably even when authority revocation fails;
startup reconciliation revokes interrupted jobs. The relay checks a live
job-admission socket created by the root wrapper before dropping privileges.
The root-owned parent and socket cannot be replaced by an agent process.
Revoked, expired, non-active or revocation-pending records are denied.

The authority HMAC key is supplied as `NOTEBOOKLM_AUTHORITY_SECRET` by the
canonical 1Password Environment. It must contain at least 32 bytes. The Bridge
wrapper treats it as optional while the feature is disabled, but passes it to
the Bridge only through the private file descriptor. The authority service
requires it to start.

## Agent transports

The ChatGPT CLI/OpenCode v2 launcher supplies a per-process OpenCode override
only when a job-scoped capability is present and adds `--standalone` so the
private OpenCode server inherits that job's environment instead of reusing the
shared background service. OpenCode uses its local stdio transport with
`{env:NOTEBOOKLM_MCP_TOKEN}` substitution. Gemini CLI uses its
agent-only `~/.gemini/settings.json` MCP entry and expands the bearer from its
`env` block. Antigravity uses its global `~/.gemini/config/mcp_config.json`
stdio entry and inherits the capability from the job process. All three use
the same stdio adapter, which forwards MCP messages to the loopback relay and
never writes the bearer to stdout or process arguments.

The approved tools are notebook_list, notebook_describe, source_list,
source_read, source_search, chat_ask, chat_start, chat_status, and chat_cancel.
Discovery is filtered and every tool call is checked again. NotebookLM answer
content, citations and conversation IDs pass through unchanged.

## Tenant notebook scope

The root-owned, mode 0644 `/opt/config/agent-bridge/notebooklm-scope.json`
policy is re-read on every tool call. Its schema is version 1 with a `tenants`
object keyed by canonical organization UUID; each value is an array of
objects with `id` (canonical notebook UUID) and `conversationIds` (explicit
approved conversation IDs). The installer creates an empty policy by default
and preserves existing policy. No notebook is assigned to multiple tenants.
Notebook discovery returns only configured IDs, not the account-wide catalog.
All notebook references must be exact IDs. Because notebooklm-py implicitly
reuses the most recent conversation, chat operations require an explicit
approved conversation ID. Detached chat start and task-ID polling/cancellation
remain denied until a safe ownership and new-conversation mechanism exists.
The dedicated nftables guard restricts direct upstream port 9420 to the
relay UID and root; agents must use the authorized Unix-socket relay. The
installer installs a service dependency before activating the relay. Host
firewall administration must preserve this dedicated table.

## Installation and activation

Run scripts/linux/install-notebooklm-relay.sh as root to create the separate
authority and relay identities, authority-owned capability directory, private
Unix socket runtime, upstream firewall guard, service units and agent-only MCP configuration. The
installer stops the Bridge, authority and relay before changing supplementary
groups and store ownership. It rejects hard-linked records and special files
rather than changing their ownership, then leaves the Bridge stopped. The
installer installs but leaves the authority unit disabled until the canonical
1Password Environment contains `NOTEBOOKLM_AUTHORITY_SECRET`. It starts the
read-only relay independently. Once the secret is present, run
`systemctl enable --now notebooklm-authority.service`; after its socket is
ready, start `agent-bridge.service` to restore Bridge processing. The
NotebookLM feature flag remains default-off until separately enabled.

`BRIDGE_NOTEBOOKLM_MCP_ENABLED` remains false by default. After this branch is
merged and deployed, add the authority secret to the canonical 1Password
Environment, start `notebooklm-authority.service`, and restart
`agent-bridge.service`. Only then set `BRIDGE_NOTEBOOKLM_MCP_ENABLED=true` in the root-owned
`/opt/config/agent-bridge/runtime.env` and restart the Bridge. The privilege-drop
wrapper reads this exact nonsecret setting before opening the live-admission
socket, since the 1Password resolver filters inherited environment. Until activation, no agent capability can be issued.

Tests:
- scripts/test-notebooklm-authority-ipc.mjs
- scripts/test-notebooklm-capability.mjs
- scripts/test-notebooklm-mcp-proxy.mjs
- scripts/test-notebooklm-relay.mjs
- scripts/test-notebooklm-installer.py
- scripts/test-notebooklm-service-exec.py
