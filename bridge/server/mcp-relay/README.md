# NotebookLM MCP relay

The relay exposes the existing notebooklm-py Streamable HTTP service through a
separate authenticated loopback listener.

- Upstream: http://127.0.0.1:9420/mcp
- Relay: http://127.0.0.1:9430/mcp/notebooklm
- Health: http://127.0.0.1:9430/health
- Listener bind is hard-coded to 127.0.0.1; the server refuses other bind
  addresses.
- No Cloudflare route or public ingress is configured.

## Runtime identities and data boundary

agent-bridge issues and revokes capabilities. It writes only capability
records to /opt/state/notebooklm-capabilities. The directory is owned by
agent-bridge:notebooklm-capability, mode 2750; records are mode 0640.
The dedicated notebooklm-relay service identity is a member of
notebooklm-capability and receives read-only access to that directory.
It does not receive access to the private job ledger, Bridge secrets, Google
cookies, or the notebooklm-mcp service environment.

The Bridge systemd drop-in adds only the capability directory to its existing
writable paths. The relay has a separate hardened systemd unit, no writable
paths, no Linux capabilities, and IP address filtering limited to localhost.
The relay reads the deployed agents/registry.json to enforce each agent's
current notebooklm tool allowlist.

notebooklm-capability-store.mjs stores one SHA-256 token digest and its
immutable job/session/tenant/issue/agent/worker binding per capability. The
raw bearer is never written to disk. The relay's authenticator reads only this
narrow capability store. Job identity fields become immutable once a
capability has been issued. The Bridge revokes the store record before it
persists a terminal or interrupted job transition.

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

## Installation and activation

Run scripts/linux/install-notebooklm-relay.sh as root to create the dedicated
identity/group, capability directory, relay runtime, systemd unit and Bridge
write-path drop-in. The installer starts the relay but does not enable
capability issuance or restart the Bridge.

BRIDGE_NOTEBOOKLM_MCP_ENABLED remains false by default. After this branch is
merged and deployed, restart agent-bridge.service so it loads the capability
store integration and supplementary group. Then enable the feature flag in the
canonical Bridge environment and restart it. Until that activation, the relay
health endpoint is available but all MCP requests require a valid capability.

Tests:
- scripts/test-notebooklm-capability.mjs
- scripts/test-notebooklm-mcp-proxy.mjs
- scripts/test-notebooklm-relay.mjs
