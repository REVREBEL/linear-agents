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

Use `CHAT_DIR=/opt/user-state/bridge/agent-connect` and a mode 0600 `env`
file at that directory. Configure:

- `CHATGPT_TRANSPORT=ssh`
- `AGENT_CONNECT_SSH_HOST=macos`
- `AGENT_CONNECT_REMOTE_NODE=/usr/local/bin/node`
- `AGENT_CONNECT_REMOTE_ENTRY=/Users/garystringham/.local/share/agent-connect/transport/ssh-receiver.mjs`
- `OPENCODE_BIN=/usr/local/bin/opencode`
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
