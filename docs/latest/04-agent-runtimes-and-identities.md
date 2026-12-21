# Agent Bridge Domain — Agent Runtimes, Policies & Identity Isolation

This specification documents the production agent-runtime architecture, policy enforcement layers, and identity isolation boundaries for the `agent-bridge` domain on Ubuntu 26.04 LTS (Resolute Raccoon). It defines how shared executables, administrator-enforced guardrails, per-agent private state, collaborative Git workspaces, and the OpenChamber → `agent-connect` → ChatGPT review loop operate concurrently under a single human operator, AI-helpdesk config workflows, and automated `agent-bridge` orchestration.

---

## 1. Separation of Concerns: Binaries, Policies, and Identity Homes

On this host, running multiple AI coding CLIs and orchestrators under a single system requires strict separation between executable code, policy configuration, and mutable identity state. Co-locating binaries with authentication tokens or mixing human operator credentials with automated agent sessions risks privilege escalation, cross-identity token leakage, and accidental exposure of secrets during helpdesk inspection. The architecture enforces a three-tier boundary across every `agent-bridge` runtime.

| Architectural Tier | Canonical Host Location(s) | Mutability & Access Control | Purpose & Contents |
| :--- | :--- | :--- | :--- |
| **Shared Binaries & Runtimes** | `/opt/bin/`, `/opt/tools/`, `/opt/services/` | `root:bridge-ops`, `0755` (read/execute only for agents) | Shared CLI entrypoints, Volta/Node.js, Python/`uv`, and immutable service code. Contains zero user state or credentials. |
| **Admin Policy & Shared Config** | `/etc/codex/`, `/etc/gemini-cli/`, `/etc/qwen-code/`, `/opt/state/services/<svc>/` | `root:bridge-ops`, `0755` for `/etc/*`; service-owned `0750` for `/opt/state/services/<svc>/` | System-enforced requirements, default settings, `op://` templates, and shared routing/skill definitions. |
| **Private Identity State & Secrets** | `/opt/state/agents/<agent>/`, `/opt/state/services/<svc>/`, `/opt/secrets/` | `agent-bridge:agent-bridge` `0700` (`/opt/state/agents`); `root:root` `0700` / `0600` (`/opt/secrets`) | Per-agent OAuth tokens, API keys, `.env` secrets, SQLite session histories, and 1Password Connect credentials. Inaccessible to other accounts and AI helpdesk workflows. |

Service accounts (`agent-bridge`, `opencode`, `openchamber`, `memu`, `perch-mcp`) run as locked system identities (`/usr/sbin/nologin`) provisioned via `sysusers.d(5)`, while the human operator (`<admin>`) retains personal interactive CLI state inside `/home/<admin>/` (`0750`). Service-level API keys and database DSNs are stored in `/opt/secrets/` (`0600`) or resolved at startup from the loopback 1Password Connect server (`http://127.0.0.1:8080`) using scoped read-only `OP_CONNECT_TOKEN` values injected via `systemd` `LoadCredential=` or `0600` `EnvironmentFile=`.

---

## 2. Per-Agent Configuration, Policy, and Storage Reference

Each agent CLI exhibits distinct XDG Base Directory compliance, policy-file precedence, and credential storage behavior on Linux. The reference matrix below summarizes how each `agent-bridge` domain runtime is anchored on the host, followed by detailed operational specifications for each runtime.

| Agent / Router | Shared Binary / Launcher | Admin / System Policy Layer | Private Identity Home & Env Override | Auth / Credential Storage & Mode | MCP Config Boundary (Global vs. Project) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`codex`** | `/opt/bin/codex` | `/etc/codex/requirements.toml`, `/etc/codex/config.toml`, `/etc/codex/managed_config.toml` | `/opt/state/agents/codex/` via `CODEX_HOME` | `auth.json` under `CODEX_HOME` (`file`, `keyring`, `auto`, or `ephemeral`); dir `0700`, file `0600` | `requirements.toml` `[mcp_servers]` identity allowlist constrains global and trusted `.codex/config.toml` |
| **`gemini`** | `/opt/bin/gemini` | `/etc/gemini-cli/system-defaults.json` (`GEMINI_CLI_SYSTEM_DEFAULTS_PATH`), `/etc/gemini-cli/settings.json` (`GEMINI_CLI_SYSTEM_SETTINGS_PATH`) | `/opt/state/agents/gemini/` via `GEMINI_CLI_HOME` (creates `.gemini/` inside) | `oauth_creds.json` / `GEMINI_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` inside `GEMINI_CLI_HOME` (`0700`) | `mcp.allowed` + `mcpServers` in system `settings.json` override and filter user/project `.gemini/settings.json` |
| **`kilo`** | `/opt/bin/kilo` | Global `kilo.jsonc` under `XDG_CONFIG_HOME/kilo/` | `/opt/state/agents/kilo/` via `XDG_CONFIG_HOME` | Provider auth credentials isolated inside `/opt/state/agents/kilo/` (`0700`) | `mcp` key in global `kilo.jsonc`; project `./kilo.jsonc` or `./.kilo/kilo.jsonc` overrides global |
| **`qwen`** | `/opt/bin/qwen` | `/etc/qwen-code/system-defaults.json`, `/etc/qwen-code/settings.json` (native system paths) | `/opt/state/agents/qwen/` via `QWEN_HOME` (or `~/.qwen/` for human) | `modelProviders` `envKey` referencing `process.env` or `0600` `.env` inside `QWEN_HOME` (`0700`) | `mcp.allowed` / `mcp.excluded` / `mcpServers` in system `settings.json`; workspace `.qwen/settings.json` |
| **`mistral`** | `/opt/bin/vibe` | Admin-managed config (highest precedence) + `VIBE_HOME/config.toml` | `/opt/state/agents/mistral/` via `VIBE_HOME` | `.env` inside `VIBE_HOME` (`0700`, `.env` `0600`) or `MISTRAL_API_KEY` via `systemd` | `mcp_servers` in `VIBE_HOME/config.toml`; project `.vibe/config.toml` loaded only when folder is trusted |
| **`opencode`** | `/opt/bin/opencode` (`/opt/services/opencode/`) | `/opt/state/services/opencode/config/opencode.json` (`OPENCODE_CONFIG_DIR`, `OPENCODE_CONFIG`) | Service: `/opt/state/services/opencode/` (`OPENCODE_DATA_DIR`); Human CLI: `~/.config/opencode/` | `OPENCODE_PASSWORD`, `OPENCODE_JWT_SECRET`, and provider keys in `/opt/secrets/opencode.env` (`0600`) | Central MCP definitions in `/opt/state/services/opencode/config/opencode.json` shared across connected clients |
| **`agent-connect`** | `/opt/services/agent-connect/router/cli-router.mjs` | `agent-bridge` ABR-106 `agent-connect-bridge-dispatch.mjs` + `packages/agent-connect/bridge/host-dispatch.mjs` | `/opt/state/services/agent-connect/` via `CHAT_DIR` | Mode `0600` `$CHAT_DIR/env` or `/opt/secrets/agent-connect.env` (`0600`) + SSH transport keys (`AGENT_CONNECT_SSH_HOST=macos`) | Local conversation router only; zero Linear, GitHub, or MCP execution authority |
| **`trae`** | Remote macOS `TRAE_BIN` over SSH (`MAC_SSH_HOST="macos"`) | Remote macOS host policy & `agent-bridge` `agents/registry.json` contract | User-scoped IDE config on remote macOS host | Managed on remote macOS host; SSH dispatch uses isolated transport keys | Managed within remote macOS Trae IDE workspace configuration |

### 2.1 OpenAI Codex CLI (`codex`)

Codex executes from the shared binary at `/opt/bin/codex` and relocates all per-identity state via `CODEX_HOME=/opt/state/agents/codex` (`0700`, owned by `agent-bridge:agent-bridge`). Because Codex does not follow XDG Base Directory variables natively, `CODEX_HOME` is the mandatory isolation boundary separating the `agent-bridge` runtime from the human operator's `~/.codex/`.

Configuration and policy enforcement operate across two distinct layers. System administrators enforce non-overridable guardrails in `/etc/codex/requirements.toml`—constraining `allowed_approval_policies` and `allowed_sandbox_modes` (for example, blocking `--ask-for-approval never` and `--sandbox danger-full-access`), enforcing `[rules]` command policies, and pinning `cli_auth_credentials_store`—while baseline defaults live in `/etc/codex/config.toml` and `/etc/codex/managed_config.toml`. For configuration values, Codex resolves precedence from highest to lowest: CLI flags and `--config` overrides, trusted project `.codex/config.toml` files, `--profile` files, `$CODEX_HOME/config.toml`, cloud-managed defaults, `/etc/codex/config.toml`, and built-in defaults. Untrusted repositories have their `.codex/` layers skipped automatically.

Authentication credentials are stored in `$CODEX_HOME/auth.json` (`0600`) when `cli_auth_credentials_store = "file"` is active on this headless server, or supplied via `CODEX_ACCESS_TOKEN` or API key environment variables; `auth.json` is treated as a live password and never shared across identities. MCP servers are governed by the `[mcp_servers]` identity allowlist in `requirements.toml` (matching exact stdio `command` executables or streamable HTTP `url` endpoints), preventing untrusted project configs from enabling unauthorized MCP servers.

### 2.2 Google Gemini CLI (`gemini`)

Gemini CLI runs from `/opt/bin/gemini` under Node.js and isolates its `.gemini/` state directory by setting `GEMINI_CLI_HOME=/opt/state/agents/gemini` (`0700`). Setting `GEMINI_CLI_HOME` causes the CLI to create and read `/opt/state/agents/gemini/.gemini/` rather than writing into a user's home directory, keeping OAuth tokens, extension integrity state, and session histories isolated per identity.

Administrator policy is enforced through `/etc/gemini-cli/system-defaults.json` (lowest precedence base defaults, overridable via `GEMINI_CLI_SYSTEM_DEFAULTS_PATH`) and `/etc/gemini-cli/settings.json` (highest precedence system overrides, overridable via `GEMINI_CLI_SYSTEM_SETTINGS_PATH`). Between those layers, Gemini CLI merges `$GEMINI_CLI_HOME/.gemini/settings.json` and project-level `<project>/.gemini/settings.json` (gated by `security.folderTrust.enabled`). Array settings such as `context.includeDirectories` concatenate across layers, while `mcpServers` objects merge with system overrides winning on key collisions.

For authentication, Gemini CLI stores OAuth credentials in `oauth_creds.json` inside `$GEMINI_CLI_HOME/.gemini/` (`0700`) when using `oauth-personal` (`security.auth.enforcedType`), or reads `GEMINI_API_KEY` and `GOOGLE_APPLICATION_CREDENTIALS` from protected environment injection. For MCP security, `/etc/gemini-cli/settings.json` defines both `mcp.allowed` (an explicit allowlist) and canonical `mcpServers` entries; Gemini CLI enforces root-ownership and non-group-writable checks on every local MCP executable and wrapper script, skipping any server whose command fails permission validation.

### 2.3 Kilo Code (`kilo`)

Kilo Code executes from `/opt/bin/kilo`, supports both CLI invocations and headless `kilo serve` / `kilo daemon` operation, and follows XDG Base Directory conventions for configuration (`XDG_CONFIG_HOME`). For the `agent-bridge` domain, `XDG_CONFIG_HOME=/opt/state/agents/kilo` (`0700`) isolates global settings and `kilo auth` credentials at `/opt/state/agents/kilo/kilo/kilo.jsonc`, completely separate from `/opt/state/services/opencode/config/` (Kilo does not fall back to `.opencode` directories).

Global defaults reside in `$XDG_CONFIG_HOME/kilo/kilo.jsonc` (deep-merged with `kilo.json` if present in the same directory), while project-specific overrides live in `./kilo.jsonc` or `./.kilo/kilo.jsonc` (with `.kilo/kilo.jsonc` taking precedence if both exist in a repository). Kilo Code avoids embedding plaintext API keys in `kilo.jsonc` by supporting `{env:VARIABLE_NAME}` interpolation so secrets resolve from protected environment variables at runtime.

MCP servers are configured under the top-level `mcp` key (supporting `type: "local"` for stdio and `type: "remote"` for Streamable HTTP), where project-level `.kilo/kilo.jsonc` entries override global entries. Tool execution permissions for MCP tools follow the `{server}_{tool}` permission key convention in `kilo.jsonc`.

### 2.4 Qwen Code (`qwen`)

Qwen Code runs from `/opt/bin/qwen` and provides a native split between system-wide administration and per-identity runtime state. System defaults and overrides use the native `/etc/qwen-code/system-defaults.json` and `/etc/qwen-code/settings.json` paths, while per-agent state is isolated in `/opt/state/agents/qwen/` (`0700`) via `QWEN_HOME=/opt/state/agents/qwen`.

Settings merge in four tiers: system defaults (lowest), `$QWEN_HOME/settings.json`, project `.qwen/settings.json`, and system overrides (highest). Security-sensitive controls—including `tools.executionSandbox` (`read-only` or `workspace-write`), `slashCommands.disabled`, and operator-only review settings—are honored exclusively from operator scopes and ignored if present in a workspace `.qwen/settings.json`. Qwen Code also enforces a strict loader denylist that rejects `NODE_OPTIONS`, `LD_PRELOAD`, `OPENSSL_CONF`, `GIT_SSH_COMMAND`, and `XDG_CONFIG_HOME` overrides from `.env` files.

Credentials are never persisted in `settings.json`; instead, `modelProviders` entries declare an `envKey` (such as `OPENAI_API_KEY`, `GEMINI_API_KEY`, or `BAILIAN_CODING_PLAN_API_KEY`) resolved from `$QWEN_HOME/.env` (`0600`) or `systemd`-injected environment variables. MCP servers are declared under `mcpServers` and constrained via `mcp.allowed` and `mcp.excluded` in the system `settings.json`.

### 2.5 Mistral Vibe CLI (`mistral`)

Mistral Vibe CLI executes from `/opt/bin/vibe` and consolidates its entire per-identity configuration, credentials, custom agents, skills, and session logs under `VIBE_HOME=/opt/state/agents/mistral` (`0700`). Because `VIBE_HOME` co-locates `config.toml` and `.env` (`0600`, holding `MISTRAL_API_KEY` and provider credentials) inside a single root, `VIBE_HOME` is never shared between the human operator and `agent-bridge` domain runs.

Precedence runs from highest to lowest: admin-managed configuration, active approval policy, active agent file (`$VIBE_HOME/agents/`), CLI flags, `VIBE_*` environment variables, project `.vibe/config.toml` (loaded only when the folder is trusted), and `$VIBE_HOME/config.toml`. In programmatic mode (`vibe --prompt ...` or `vibe -p --agent-socket`), Vibe supports `--auto-approve`, `--max-turns`, `--max-tokens`, and `--enabled-tools` / `--disabled-tools` filters; when running over `--agent-socket`, project `.vibe/` config, hooks, and MCP servers are ignored to prevent untrusted workspace code execution on the host.

### 2.6 OpenCode (`opencode`) & OpenChamber (`openchamber`)

OpenCode operates as a **central shared `systemd` daemon** (`opencode-central.service`, listening on `127.0.0.1:4096`) rather than an isolated per-agent CLI home. Its immutable application package resides in `/opt/services/opencode/` (exposed at `/opt/bin/opencode`), its shared configuration (`opencode.json`, `agents/`, `commands/`, `skills/`) lives in `/opt/state/services/opencode/config/` (`OPENCODE_CONFIG_DIR` and `OPENCODE_CONFIG`), its durable SQLite/session state lives in `/opt/state/services/opencode/` (`OPENCODE_DATA_DIR`), and its disposable caches live in `/opt/cache/services/opencode/`.

OpenChamber (`openchamber.service`, listening on `127.0.0.1:3000`) connects directly to this shared server over loopback using `OPENCODE_HOST=127.0.0.1`, `OPENCODE_PORT=4096`, and `OPENCODE_SKIP_START=true`, while storing its own UI state and chats under `/opt/state/services/openchamber/` (`OPENCHAMBER_DATA_DIR` and `OPENCHAMBER_CHATS_DIR`). Server secrets (`OPENCODE_PASSWORD`, `OPENCODE_JWT_SECRET`, and provider keys) are stored in `/opt/secrets/opencode.env` (`0600`) or injected via `LoadCredentialEncrypted=` from 1Password Connect. Central MCP server definitions live in `/opt/state/services/opencode/config/opencode.json`, while the human operator's ad-hoc interactive CLI runs remain isolated in `/home/<admin>/.config/opencode/`.

### 2.7 Trae (`trae`)

Trae is registered in `agent-bridge`'s `agents/registry.json` (`schemaVersion: 2`) as a `remote_cli` runtime (`executionHost: "remote_mac"`) rather than a local Ubuntu Linux CLI. When `agent-bridge` dispatches a Trae task, it invokes the remote macOS runner over SSH (`MAC_SSH_HOST="macos"`, targeting `TRAE_BIN` on the macOS host) using isolated SSH transport keys. All Trae IDE preferences and user-scoped authentication remain on the remote macOS host rather than under `/opt/state/agents/` on Ubuntu.

### 2.8 MemU Semantic Memory Isolation (`memu`)

Although `memu` is a service rather than an interactive coding agent, it enforces identity isolation for long-term agent recall across the `agent-bridge` domain. Its Python 3.13 virtual environment lives in `/opt/services/memu/.venv/`, while durable memory lives in Percona Distribution for PostgreSQL 18 (`agent_memory` database, `memu` schema, `pgvector` 0.8.1) on `/var/run/postgresql` port `5433`.

Schema and table ownership belong to `postgres` with `FORCE ROW LEVEL SECURITY` enabled on `memu.recall_files` and `memu.recall_file_segments`. Access is mediated by `verified-memory-authority.service` over `/run/bridge-memory-authority/bridge.sock` using scoped, `NOBYPASSRLS` PostgreSQL login roles (`bmr_<56-hex>` for reads and `bmw_<56-hex>` for writes) keyed to `session_user`, preventing any agent or service account from reading or mutating another scope's memory.

### 2.9 `agent-connect` & the OpenChamber / OpenRouter → ChatGPT Review Loop

`agent-connect` (`packages/agent-connect` in `REVREBEL/linear-agents`, running as `agent-connect.service`) is the host-local conversation router and SSE turn watcher that bridges `opencode-central.service` / `openchamber.service` sessions to cross-agent review turns, including remote macOS ChatGPT conversations over SSH.

#### `agent-bridge` vs. `agent-connect` Ownership Boundary
* **`agent-bridge` owns all authoritative control-plane state:** Linear job admission, `/jobs` authorization, GitHub webhook/PR state, the durable review inbox (`bridge/orchestration/review-inbox.mjs`), published GitHub review verification (`bridge/orchestration/review-delivery.mjs`), merging, and Linear task closeout belong exclusively to `agent-bridge`.
* **`agent-connect` owns local conversation routing only:** `agent-connect` tracks session-to-session routes (`routes.json`, `routes.jsonl`, serialized via `routes.json.lock` with a 20-second fail-closed wait) and forwards turn messages between adapters (`opencode`, `openchamber`, `opendesign`, `chatgbt`). Text from an agent reply is **never** a job completion receipt or GitHub approval.
* **ABR-106 Protected Dispatch Boundary:** `bridge/orchestration/agent-connect-bridge-dispatch.mjs` provides an opt-in Bridge adapter that revalidates operator-injected admission (`jobKey`, immutable `operationId`, `organizationId`, `repositoryRoot`, `branch`, `agent`, `issue`, `session`, `host`) against the canonical job ledger before calling `packages/agent-connect/bridge/host-dispatch.mjs` and `local-agent-sender.mjs`. Host state roots require `0700` ownership by the service account (reply files `0600`), writing durable `accepted`/`running`/`completed`/`uncertain` records and failing closed on unknown outcomes.

#### End-to-End OpenChamber / OpenRouter → `agent-connect` → ChatGPT Loop
1. **Linear Ingress & Workspace Dispatch:** Linear `AgentSessionEvent` webhooks hit the Cloudflare Worker, which forwards `/jobs` to `agent-bridge.service` (`127.0.0.1:8788`). `agent-bridge` validates the job, prepares the workspace/worktree, and dispatches coding execution (including OpenCode/OpenRouter-backed runs via `opencode-central.service`).
2. **Shared OpenCode & OpenChamber Execution:** `opencode-central.service` (`127.0.0.1:4096`) hosts the active OpenCode/OpenRouter session, while `openchamber.service` (`127.0.0.1:3000`, configured with `OPENCODE_SKIP_START=true`, `OPENCODE_HOST=127.0.0.1`, `OPENCODE_PORT=4096`) provides the web UI and multi-session orchestrator against the same central server.
3. **SSE Turn Watching (`agent-connect`):** `agent-connect.service` executes `router/cli-router.mjs watch`, using `router/event-watcher.mjs` to subscribe to Server-Sent Events on `OC_SERVER_URL` and `CH_SERVER_URL` (aligned to `http://127.0.0.1:4096`). When a turn finishes or a session archives, `event-watcher.mjs` fetches the last assistant message, pins the authorized `conversationId` per `agentId`, and advances the route in `routes.json`.
4. **Remote ChatGPT Review Handoff (`CHATGPT_TRANSPORT=ssh`):** For ChatGPT review routing on Ubuntu, `agent-connect` uses `CHATGPT_TRANSPORT=ssh` (`AGENT_CONNECT_SSH_HOST=macos`, `AGENT_CONNECT_REMOTE_NODE`, `AGENT_CONNECT_REMOTE_ENTRY`) to invoke `ssh-receiver.mjs` on macOS. Every remote GPT send requires a **pinned ChatGPT conversation UUID**—the Mac default conversation is never reused across Ubuntu jobs, and coding vs. reviewer sessions remain separately configured and authorized.
5. **Verified Review Closeout (`agent-bridge`):** Review outputs return to `agent-bridge`'s `review-inbox.mjs` (`GET /reviews/pending`, `POST /reviews/claim`, `POST /reviews/complete`), where `review-delivery.mjs` (`verifyPublishedGithubReview`) independently verifies the published GitHub review against the live PR head SHA and reviewer login before any Linear or PR state transition occurs.

---

## 3. Shared Agent Tooling, Wrappers, and Execution Authority

Shared orchestration utilities, context resolvers, and skill catalogs are decoupled from both `/opt/state/agents/` and repository checkouts so every `agent-bridge` component resolves the same tooling without duplicating wrappers across accounts.

* **Shared Launchers (`/opt/bin/`):** Hosts `/opt/bin/agent-context` (the reviewed context resolver CLI wired to `.agents/context.yaml`) and `/opt/bin/agent-exec` (the shared execution launcher), alongside unified symlinks for all developer tools and agent CLIs.
* **Host-Level Operator Scripts (`/opt/tools/scripts/`):** Contains reusable, admin-maintained maintenance, backup, and runtime reconciliation scripts.
* **Context Templates, Skills & Registries (`/opt/state/services/agent-bridge/context/` and `/opt/state/services/opencode/config/skills/`):** Holds managed copies of context schemas, `README` templates, shared skill definitions, and non-secret routing/profile metadata.

A foundational invariant of the `agent-bridge` domain is that **the presence of a binary, wrapper, directory, or profile never grants execution authority on its own**. Host-local runtime manifests (such as `agent-runtimes.json`, `status: staged-not-integrated`) and research candidate profiles (`agents/profiles/`) are descriptive inventory metadata only. Actual dispatch authorization, workspace validation, and `mcpToolAllowlist` enforcement are governed exclusively by `agent-bridge` runtime code against the reviewed Git-controlled `agents/registry.json` (`schemaVersion: 2`) and `systemd` unit confinement.

---

## 4. Workspace and Repository Access Model

Collaborative code access is separated by lifecycle and persistence so that `agent-bridge` domain agents can read, edit, test, and open pull requests without file-ownership collisions or secret leakage.

| Workspace Tier | Canonical Path | Ownership & POSIX Mode / ACL | Purpose & Isolation Rules |
| :--- | :--- | :--- | :--- |
| **Platform Repository** | `/opt/workspaces/linear-agents/` & `/opt/workspaces/linear-agents-worktrees/` | `root:bridge-ops`, `2775` (`setgid`) + `d:g:bridge-ops:rwX,g:bridge-ops:rwX` | Collaborative `agent-bridge` development checkout and developer worktrees. `setgid` and default ACLs ensure files created by `<admin>` or `agent-bridge` remain group-writable by both. |
| **Client & Project Repositories** | `/srv/repos/<project>/` | `root:bridge-ops`, `2775` (`setgid`) + `bridge-ops` default ACLs | Persistent client web applications and non-bridge project checkouts, kept outside `/opt` per FHS 3.0. |
| **Ephemeral Orchestrator Workstreams** | `/var/lib/agent-bridge/worktrees/` & `/var/lib/opencode/worktrees/` | `agent-bridge:agent-bridge` / `opencode:opencode`, `0750` | Temporary clones and per-session Git worktrees created by the orchestrator for PR execution and deleted after merge. |

To prevent credential leakage and cross-boundary tampering inside repositories, three controls operate together:

1. **Dynamic Git Exclude Protection:** Transient per-task files inside a workspace (such as `.linear-agent/` state or task metadata) are dynamically registered in `.git/info/exclude`, alongside root `.gitignore` rules blocking `.env*`, `*.pid`, `*.log`, and `wrangler.local.*.jsonc`.
2. **Untrusted Project Config Gating:** `codex`, `gemini`, `qwen`, and `mistral` all gate project-local `.codex/`, `.gemini/`, `.qwen/`, and `.vibe/` configuration and hook execution behind explicit folder-trust checks, while system-level policies in `/etc/` retain override precedence.
3. **Confined `systemd` Write Surfaces:** Under `ProtectSystem=strict` and `ProtectHome=yes` (or `read-only` where inspecting `/home/bridge`), `agent-bridge.service` receives explicit `ReadWritePaths=` only for `/opt/state/services/agent-bridge`, `/opt/state/agents`, `/opt/workspaces`, `/srv/repos`, and `/var/lib/agent-bridge/worktrees`. Immutable code in `/opt/services/` and `/opt/tools/` remains read-only at runtime, and `/opt/secrets/` (`0700 root:root`) is completely inaccessible to agent processes.

---

## 5. Read-Only Agent Inspection Commands

All commands below are strictly non-destructive and safe to run against the live host to verify binary resolution, isolated home paths, configuration precedence, `agent-connect` routes, and filesystem permissions.

```bash
# 1. Verify shared binary resolution under a clean service-equivalent PATH
sudo -u agent-bridge env -i PATH=/opt/bin:/usr/local/bin:/usr/bin:/bin \
  which codex gemini kilo qwen vibe opencode agent-context agent-exec

# 2. Verify isolated agent state directory ownership and permissions (must be 0700)
ls -ld /opt/state/agents /opt/state/agents/{codex,gemini,kilo,mistral,qwen,cli-auth}
ls -ld /opt/secrets /opt/state/services /opt/services

# 3. Inspect active Codex authentication and managed requirements (read-only)
sudo -u agent-bridge env CODEX_HOME=/opt/state/agents/codex codex login status
ls -l /etc/codex/requirements.toml /etc/codex/config.toml

# 4. Inspect Gemini CLI and Qwen Code system policy layers
ls -l /etc/gemini-cli/{system-defaults.json,settings.json} \
      /etc/qwen-code/{system-defaults.json,settings.json}

# 5. Validate Mistral Vibe configuration schema against VIBE_HOME
sudo -u agent-bridge env VIBE_HOME=/opt/state/agents/mistral vibe config schema >/dev/null && echo "Vibe schema OK"

# 6. Verify collaborative workspace setgid and POSIX default ACLs
getfacl /opt/workspaces /srv/repos

# 7. Verify OpenCode central daemon, OpenChamber, agent-connect, and verified-memory-authority status
systemctl status opencode-central.service openchamber.service agent-bridge.service agent-connect.service verified-memory-authority.service --no-pager

# 8. Inspect agent-connect route ledger state (read-only)
CHAT_DIR=/opt/state/services/agent-connect node /opt/services/agent-connect/router/cli-router.mjs routes --json
```
