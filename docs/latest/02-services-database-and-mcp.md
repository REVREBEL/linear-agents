# Services, Daemons, Percona PostgreSQL 18 & MCP Servers

This specification defines the production service topology, filesystem boundaries, database isolation model, and `systemd` execution standards on **Ubuntu 26.04 LTS (Resolute Raccoon)**. All persistent workloads separate immutable code and shared toolchains under `/opt` and `/usr` from service-owned mutable state, configuration, and root-protected credentials.

---

## 1. Service Inventory Table

| Service | Unit / Compose Name | Run-As User / Group | Bind Address / Port | Root Path | Config Path | State Path | Startup Dependencies |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`agent-bridge`** | `agent-bridge.service` | `agent-bridge:bridge-ops` *(legacy unit: `bridge:bridge`)* | `127.0.0.1:8788` | `/opt/services/agent-bridge` *(dev: `/opt/workspaces/linear-agents`)* | `/opt/state/services/agent-bridge/`, `/opt/secrets/agent-bridge.env` | `/opt/state/services/agent-bridge`, `/var/lib/agent-bridge/worktrees` | `After=network-online.target postgresql.service op-connect.service opencode-central.service` |
| **`agent-connect`** | `agent-connect.service` | `agent-bridge:bridge-ops` *(packaged unit: `bridge:bridge`)* | Local SSE watcher + SSH transport *(no public listener)* | `/opt/services/agent-connect` | `/opt/state/services/agent-connect/env` (`0600`) or `/opt/secrets/agent-connect.env` (`0600`) | `/opt/state/services/agent-connect` (`routes.json`, `routes.jsonl`, `routes.json.lock`) | `After=network-online.target opencode-central.service openchamber.service` `Wants=opencode-central.service` |
| **`opencode`** | `opencode-central.service` | `opencode:opencode` | `127.0.0.1:4096` (loopback HTTP/WS/SSE) | `/opt/services/opencode` | `/opt/state/services/opencode/config/opencode.json` | `/opt/state/services/opencode`, `/opt/cache/services/opencode` | `After=network-online.target op-connect.service` |
| **`openchamber`** | `openchamber.service` | `openchamber:openchamber` | `127.0.0.1:3000` (behind reverse proxy) | `/opt/services/openchamber` | `/opt/state/services/openchamber/settings.json` | `/opt/state/services/openchamber` (`settings.json`, `data/`, `chats/`) | `After=network-online.target op-connect.service opencode-central.service` `Requires=opencode-central.service` |
| **`memu`** | `memu.service` / `verified-memory-authority.service` | `memu:memu` (service) / `root:bridge` (authority IPC) | Loopback HTTP / Unix IPC socket (`/run/bridge-memory-authority/bridge.sock`) | `/opt/services/memu` (`.venv`), `/var/lib/bridge-memory-authority-code` | `/opt/state/services/memu/`, `/opt/secrets/memu.env` | PostgreSQL 18 (`agent_memory` DB, `memu` schema), `/var/lib/bridge-memory-authority` | `After=network-online.target postgresql.service op-connect.service` `Requires=postgresql.service` |
| **`semantic-perch-intelligence-mcp`** | `semantic-perch-intelligence-mcp.service` | `perch-mcp:perch-mcp` | Loopback stdio / local MCP transport | `/opt/services/semantic-perch-intelligence-mcp` (read-only checkout) | `/opt/state/services/semantic-perch-intelligence-mcp/`, `/opt/secrets/perch-mcp.env` | `/opt/state/services/semantic-perch-intelligence-mcp` | `After=network-online.target op-connect.service` |
| **`1password-connect`** | `op-connect.service` or Portainer stack (`op-connect-api`, `op-connect-sync`) | `root:docker` (unit) / container `opuser` (UID `999`) | `127.0.0.1:8080` (`connect-api`), `127.0.0.1:8081` (`connect-sync`) | `/opt/services/1password-connect` | `/opt/services/1password-connect/docker-compose.yml`, `/opt/secrets/1password-connect/1password-credentials.json` (`0600`, UID `999`, `:ro`) | `/opt/state/services/1password-connect/data` (`0750`, UID `999`) | `After=docker.service network-online.target` `Requires=docker.service` |
| **`percona-postgresql-18`** | `postgresql.service` (`postgresql@18-main.service`) | `postgres:postgres` | Unix socket `/run/postgresql` (port `5433`) & `127.0.0.1:5433` | `/usr/lib/postgresql/18` | `/etc/postgresql/18/main` (`postgresql.conf`, `pg_hba.conf`, `pg_ident.conf`) | `/var/lib/postgresql/18/main` | `After=network.target local-fs.target` |
| **`docker`** | `docker.service` (`docker.socket`) | `root:docker` | Unix socket `/run/docker.sock` | `/usr/bin/dockerd` | `/etc/docker/daemon.json` | `/var/lib/docker` | `After=network-online.target containerd.service` |

---

## 2. Core Application & Agent Services

### 2.1 `agent-bridge`
`agent-bridge` is the sole authoritative control plane for Linear job admission, GitHub webhook/PR state, verified review evidence (`review-inbox.mjs`, `review-delivery.mjs`), merging, and task closeout. It manages per-issue Git worktrees and dispatches headless coding agents (`opencode`, `agy`, `gemini`, `trae`) as well as opt-in local conversation routing through `agent-connect` (`bridge/orchestration/agent-connect-bridge-dispatch.mjs`).

* **Directory Layout:**
  * `/opt/services/agent-bridge/` — Deployed, immutable release checkout (`agent-bridge.mjs`, `bridge/`, `linear-agent-bridge/`, `memory/`, `scripts/linux/`).
  * `/opt/workspaces/linear-agents/` — Collaborative development checkout (`2775`, `root:bridge-ops` + `bridge-ops` ACL).
  * `/var/lib/agent-bridge/worktrees/` — Ephemeral per-PR orchestrator worktrees created per task and removed after merge.
  * `/opt/state/services/agent-bridge/` — Authoritative job ledger, durable session queues, conversation states, and promotion journals.
* **Environment Variables (NAMES only):**
  * `LINEAR_AGENTS_ENV_FILE` — Path to the environment file loaded by `scripts/linux/bridge.sh`.
  * `BRIDGE_HOST` — Loopback bind interface (`127.0.0.1`).
  * `BRIDGE_PORT` — Loopback HTTP listen port (`8788`).
  * `BRIDGE_SHARED_SECRET` — Shared HMAC/bearer secret for bridge ingress validation.
  * `BRIDGE_VERIFIED_MEMORY_ENABLED` — Boolean gate (`true`/`false`) enabling IPC calls to the root memory authority.
  * `ANTIGRAVITY_BIN`, `OPENCODE_BIN`, `GEMINI_BIN`, `TRAE_BIN` — Explicit absolute paths to shared/bridge-owned CLI binaries (`/opt/bin/...`).
  * `CHATGPT_OPENCODE_USER` — Left empty on Linux so child processes execute directly under the service account without `sudo` switching.
  * `CHATGPT_REVIEW_MODE`, `CHATGPT_REVIEW_INBOX_TOKEN`, `CHATGPT_REVIEW_SEND_MODE` — Review inbox (`inbox`) and optional macOS SSH initial handoff (`mac-ssh`) controls.
  * `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN` — Loopback 1Password Connect endpoint (`http://127.0.0.1:8080`) and scoped read-only service token.
* **Controls:**

```bash
sudo systemctl start|stop|restart|status agent-bridge.service
/opt/services/agent-bridge/scripts/linux/bridge.sh status
/opt/services/agent-bridge/scripts/linux/bridge.sh doctor
```

### 2.2 `opencode` (Central Shared Server)
`opencode` runs as a central, long-lived background agent server (`opencode-central.service`) so multiple clients (`openchamber`, `agent-bridge`, `agent-connect`, and operator terminals) share model catalogs, skills, and session state over `127.0.0.1:4096` without spawning competing daemon instances.

* **Directory Layout:**
  * `/opt/services/opencode/` — Immutable service package (exposed at `/opt/bin/opencode`) and maintenance scripts (`sync_free_models.py`, `update-free-models.sh`).
  * `/opt/state/services/opencode/config/` — Shared server configuration (`opencode.json`, `agents/`, `commands/`, `plugins/`, `skills/`, `snippet/`).
  * `/opt/state/services/opencode/` — Persistent server session storage and SQLite state (`OPENCODE_DATA_DIR`).
  * `/opt/cache/services/opencode/` — Disposable model/provider caches.
* **Environment Variables (NAMES only):**
  * `OPENCODE_HOST` — Loopback bind address (`127.0.0.1`).
  * `OPENCODE_PORT` — Loopback listen port (`4096`).
  * `OPENCODE_CONFIG_DIR` — Points to `/opt/state/services/opencode/config`.
  * `OPENCODE_CONFIG` — Explicit path to `/opt/state/services/opencode/config/opencode.json`.
  * `OPENCODE_DATA_DIR` — Points to `/opt/state/services/opencode`.
  * `OPENCODE_BINARY` — Absolute path to `/opt/bin/opencode`.
  * `OPENCODE_PASSWORD`, `OPENCODE_JWT_SECRET` — Server authentication password and JWT signing key injected via `LoadCredentialEncrypted=` or `0600` `EnvironmentFile=/opt/secrets/opencode.env`.
  * `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` — Explicitly pinned for service isolation so server state never leaks into `/root` or user home directories.
* **Controls:**

```bash
sudo systemctl start|stop|restart|reload|status opencode-central.service
/opt/services/opencode/scripts/update-free-models.sh
```

### 2.3 `openchamber` (Wired to Shared `opencode`)
`openchamber` provides the web UI and multi-session orchestrator, operating strictly in external-server client mode against `opencode-central.service` (`127.0.0.1:4096`) and supporting OpenRouter / free-model provider routing alongside `agent-connect` SSE observation.

* **Directory Layout:**
  * `/opt/services/openchamber/` — Immutable application installation root.
  * `/opt/state/services/openchamber/` — Mutable application data directory (`OPENCHAMBER_DATA_DIR`) where OpenChamber writes `settings.json`, `preferences.json`, `ui-passkeys.json`, `github-auth.json`, `linear-auth.json`, `message-search.sqlite`, `repository-identities/`, `extensions/`, `data/`, and `chats/` directly (without a separate `/opt/config/openchamber` symlink).
* **Environment Variables (NAMES only):**
  * `OPENCODE_SKIP_START` — Set to `true` to prevent OpenChamber from spawning a private child `opencode` process.
  * `OPENCODE_HOST` — Set to `http://127.0.0.1:4096` to target the shared `opencode-central.service`.
  * `OPENCODE_PORT` — Target port of the external shared `opencode` server (`4096`).
  * `OPENCHAMBER_OPENCODE_HEALTH_TIMEOUT_MS`, `OPENCHAMBER_OPENCODE_HEALTH_INTERVAL_MS`, `OPENCHAMBER_OPENCODE_HEALTH_CONSECUTIVE_FAILURES`, `OPENCHAMBER_OPENCODE_HEALTH_CACHE_MS` — Health probe thresholds against the shared `opencode` backend.
  * `OPENCHAMBER_HOST` — Loopback bind address for the OpenChamber HTTP server (`127.0.0.1`).
  * `OPENCHAMBER_DATA_DIR` — Points to `/opt/state/services/openchamber`.
  * `OPENCHAMBER_CHATS_DIR` — Points to `/opt/state/services/openchamber/chats` (readable by `opencode` when needed).
  * `OPENCHAMBER_UI_PASSWORD` — UI login password resolved via 1Password Connect / `LoadCredentialEncrypted=`.
  * `OPENCHAMBER_TRUSTED_PROXIES`, `OPENCHAMBER_FRAME_ANCESTORS`, `OPENCHAMBER_LAN_URL` — Reverse-proxy and origin security boundaries.
  * `OPENCHAMBER_TERMINAL_SHELL`, `OPENCHAMBER_GIT_BINARY` — Explicit binary paths for embedded terminal and Git operations.
  * `DO_NOT_TRACK` — Set to `1` to disable telemetry.
* **Controls:**

```bash
sudo systemctl start|stop|restart|status openchamber.service
```

### 2.4 `memu` (Connected to Percona PostgreSQL 18)
`memu` provides durable semantic memory backed by Percona Distribution for PostgreSQL 18 (`pgvector`) and local Ollama embeddings (`nomic-embed-text`), paired with the root-isolated `verified-memory-authority.service` IPC gate for scoped writes and signed recall.

* **Directory Layout:**
  * `/opt/services/memu/` — Python 3.13 virtual environment (`.venv/bin/memu`) and bridge runtime wrapper.
  * `/opt/state/services/memu/` — Non-secret configuration and `op://` environment templates.
  * `/var/lib/bridge-memory-authority-code/` — Root-owned (`0644`), SHA-pinned checkout executing `memory/host-ipc/authority-server.py`.
  * `/var/lib/bridge-memory-authority-runtime/` — Sealed, immutable Python runtime (`/var/lib/bridge-memory-authority-runtime/bin/python`).
  * `/var/lib/bridge-memory-authority/` — Root-private (`0700`) durable promotion journal, Ed25519/HMAC authority keys, `activation.json` (`0600`), and `m14-acceptance.json` (`0600`).
  * `/run/bridge-memory-authority/` — `systemd`-managed `RuntimeDirectory` (`0750`, `root:bridge`) hosting the privileged IPC Unix socket.
* **Environment Variables (NAMES only):**
  * `DATABASE_URL` / `MEMU_DB` — PostgreSQL 18 DSN targeting database `agent_memory` on Unix socket `/run/postgresql` port `5433`.
  * `MEMU_CONFIG_ENV` — Path to MemU environment configuration.
  * `MEMU_MEMORY_MODE` — Set to `local`.
  * `MEMU_EMBED_PROVIDER` — Set to `openai` (compatible local endpoint).
  * `MEMU_EMBED_MODEL` — Set to `nomic-embed-text`.
  * `MEMU_BASE_URL` — Local Ollama embedding endpoint (`http://127.0.0.1:11434/v1`).
  * `MEMU_API_KEY` — Local placeholder token (`local`).
  * `MEMU_TELEMETRY` — Set to `0`.
  * `PYTHONDONTWRITEBYTECODE` — Set to `1` in `verified-memory-authority.service` so no `.pyc` artifacts are written into the SHA-pinned code checkout.
* **Controls:**

```bash
sudo systemctl start|stop|restart|status memu.service
sudo systemctl start|stop|restart|status verified-memory-authority.service
```

### 2.5 `semantic-perch-intelligence-mcp`
`semantic-perch-intelligence-mcp` is a repo-backed Node.js/TypeScript Model Context Protocol (MCP) server that enforces strict separation between its read-only deployment checkout and mutable runtime state.

* **Directory Layout:**
  * `/opt/services/semantic-perch-intelligence-mcp/` — Read-only administrative deployment checkout (`dist/index.js`, `node_modules/`, `.env.example`, `ARCHITECTURE.md`). Updated exclusively by administrative release pulls and builds; never edited in place by agents.
  * `/opt/state/services/semantic-perch-intelligence-mcp/` — Non-secret configuration and `op://` reference templates (`secrets.env.template`).
  * `/opt/state/services/semantic-perch-intelligence-mcp/` — Mutable runtime state, caches, and logs writable by `perch-mcp`.
  * `/opt/secrets/perch-mcp.env` — Root-owned (`0600`) secret environment file containing `OP_CONNECT_HOST` and scoped read-only `OP_CONNECT_TOKEN`.
* **Environment Variables (NAMES only):**
  * `NODE_ENV` — Set to `production`.
  * `OP_CONNECT_HOST`, `OP_CONNECT_TOKEN` — Loopback 1Password Connect URL and scoped read-only vault token for resolving upstream API credentials at startup via `op run --env-file=/opt/state/services/semantic-perch-intelligence-mcp/secrets.env.template -- ...`.
  * Service-specific API keys and endpoint URLs defined in `.env.example` and resolved from 1Password Connect.
* **Controls:**

```bash
sudo systemctl start|stop|restart|status semantic-perch-intelligence-mcp.service
```

### 2.6 `agent-connect` (Local Conversation Router & OpenChamber Loop)
`agent-connect` (`packages/agent-connect` in `REVREBEL/linear-agents`) is the host-local agent conversation router and SSE event watcher (`router/cli-router.mjs watch`, `router/event-watcher.mjs`). It connects the central `opencode-central.service` / `openchamber.service` runtime to cross-agent review turns (including remote macOS ChatGPT conversations over SSH) without assuming any Linear or GitHub authority.

* **Relationship to `agent-bridge` (Strict Authority Boundary):**
  * **`agent-bridge`** remains the **sole owner** of Linear jobs, GitHub PR state, webhook admission, verified review evidence (`review-inbox.mjs`, `review-delivery.mjs`), merging, and task closeout.
  * **`agent-connect`** routes session messages and conversation events locally (`startRoute`, `linkRoute`, `updateRouteTurn`, `closeRoute`). Text from an agent reply or router event is **never** treated as a job completion receipt or GitHub approval.
  * Under **ABR-106** (`bridge/orchestration/agent-connect-bridge-dispatch.mjs` → `packages/agent-connect/bridge/host-dispatch.mjs` and `local-agent-sender.mjs`), `agent-bridge` revalidates operator-injected admission (`jobKey`, `operationId`, `organizationId`, `repositoryRoot`, `branch`) against the canonical job ledger before calling `agent-connect`, which writes durable, directory-synced `accepted`/`running`/`completed`/`uncertain` records and fails closed on unknown outcomes.
* **OpenChamber / OpenRouter → `agent-connect` → ChatGPT Loop:**
  1. `opencode-central.service` (`127.0.0.1:4096`) executes OpenCode/OpenRouter sessions, with `openchamber.service` (`127.0.0.1:3000`, `OPENCODE_SKIP_START=true`) attached as the shared UI and multi-session orchestrator.
  2. `agent-connect.service` runs `router/cli-router.mjs watch`, using `router/event-watcher.mjs` to subscribe to SSE turn-completion and session-archive events on `OC_SERVER_URL` and `CH_SERVER_URL`.
  3. On turn completion, `agent-connect` resolves the linked route in `routes.json`, pins the authorized native `conversationId` per `agentId`, and—when routing to ChatGPT on Ubuntu—dispatches via `CHATGPT_TRANSPORT=ssh` (`AGENT_CONNECT_SSH_HOST=macos`) to a **pinned ChatGPT conversation UUID** (never reusing the Mac default conversation across jobs).
  4. Review outputs are returned to `agent-bridge`'s `review-inbox.mjs` and verified independently against GitHub via `review-delivery.mjs` before any PR or Linear state transition.
* **Directory Layout:**
  * `/opt/services/agent-connect/` — Immutable router package (`adapters/`, `bridge/`, `deploy/`, `router/`, `state/`, `transport/`).
  * `/opt/state/services/agent-connect/` (`CHAT_DIR`) — Durable route index (`routes.json`), append-only event log (`routes.jsonl`), exclusive lock directory (`routes.json.lock`, 20s wait, fail-closed), and mode `0600` `env` file.
* **Environment Variables (NAMES only):**
  * `CHAT_DIR` — Route state directory (`/opt/state/services/agent-connect`).
  * `CHATGPT_TRANSPORT` — Set to `ssh` on Ubuntu.
  * `AGENT_CONNECT_SSH_HOST`, `AGENT_CONNECT_REMOTE_NODE`, `AGENT_CONNECT_REMOTE_ENTRY` — Preapproved SSH host alias (`macos`), remote Node binary, and remote `ssh-receiver.mjs` path.
  * `OPENCODE_BIN` — Absolute path to the shared `opencode` binary (`/opt/bin/opencode`).
  * `OC_SERVER_URL`, `CH_SERVER_URL` — Loopback URLs for `opencode-central.service` and `openchamber.service` (align to `http://127.0.0.1:4096`; `packages/agent-connect/README.md` examples use `4097`).
  * `OD_DAEMON_URL`, `OD_BIN`, `OD_CLI`, `OD_DATA_DIR` — Linux-compatible Open Design settings (when enabled; never bootstrap the macOS `.app` on Linux).
* **Controls & Unit Alignment:**
  * The packaged `packages/agent-connect/deploy/agent-connect.service` defaults to `User=bridge`, `HOME=/home/bridge`, `CHAT_DIR=/opt/user-state/bridge/agent-connect`, and `/opt/global-tools/volta/bin`. Apply `/etc/systemd/system/agent-connect.service.d/10-opt.conf` to align `User=agent-bridge`, `Group=bridge-ops`, `CHAT_DIR=/opt/state/services/agent-connect`, `HOME=/opt/state/services/agent-bridge`, `PATH=/opt/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin`, `ProtectSystem=strict`, and `ReadWritePaths=/opt/state/services/agent-connect`.

```bash
sudo systemctl start|stop|restart|status agent-connect.service
CHAT_DIR=/opt/state/services/agent-connect node /opt/services/agent-connect/router/cli-router.mjs routes --json
```

---

## 3. Percona Distribution for PostgreSQL 18

The host runs **Percona Distribution for PostgreSQL 18.7** (`percona-postgresql-18`) installed via the official Percona APT repository (`percona-ppg-18-release`), replacing upstream Ubuntu PostgreSQL packages.

### 3.1 Native OS Layout vs. `/opt` Integration Points
* **Native OS Paths (FHS / Debian-Ubuntu Cluster Standard):**
  * `/usr/lib/postgresql/18/bin/` — Server binaries (`postgres`, `pg_ctl`, `initdb`, `psql`, `pg_dump`, `pg_restore`).
  * `/etc/postgresql/18/main/` — Cluster configuration (`postgresql.conf`, `pg_hba.conf`, `pg_ident.conf`, `environment`, `start.conf`), owned by `postgres:postgres`.
  * `/var/lib/postgresql/18/main/` — Cluster data directory (`PGDATA`, mode `0700`, owned by `postgres:postgres`).
  * `/run/postgresql/` — Transient runtime directory (`02775`, `postgres:postgres`) holding the Unix domain socket `.s.PGSQL.5433` and lock files.
* **`/opt` Integration Points:**
  * `/opt/workspaces/linear-agents/memory/migrations/` — Versioned SQL DDL and authorization migrations (`001_agent_checkpoints.sql`, `002_memu_scope_authority.sql`, `003_memu_scope_login.sql`, `004_memu_scope_disable.sql`).
  * `/opt/workspaces/linear-agents/memory/scripts/` — Operational verification and canary scripts (`verify-postgres-checkpoints.sh`, `verify-memu-restricted-db.sh`, `verify-memu-isolation.sh`, `manage-host-authority-key.py`).
  * `/opt/backup/` — Logical `pg_dump --format=custom` archives and repository snapshots taken prior to schema or privilege changes.
  * `pgBackRest` (`percona-pgbackrest`) — Configured in `/etc/pgbackrest/pgbackrest.conf` with stanza repositories isolated from agent-writable paths.

### 3.2 Database, Schema, and Least-Privilege Role Boundaries
* **Database:** `agent_memory` (owned by `postgres`, default `search_path` set to `memu, public`).
* **Schemas & Tables:**
  * `memu` schema containing `alembic_version`, `recall_files`, `recall_file_segments`, and `resources`, plus the operator-only scope mapping registry.
  * Schema and table ownership belongs exclusively to the PostgreSQL operator (`postgres`), preventing agent roles from bypassing Row-Level Security (RLS) via ownership.
* **Role & RLS Boundaries (`memu` and `agent-bridge`):**
  * `bridge` / `agent_memory_app`: Non-superuser, `NOBYPASSRLS` group/identity roles with zero direct `USAGE` on `memu` and zero `SELECT`/`INSERT` privileges on `memu.recall_files`, `memu.recall_file_segments`, `memu.resources`, or `memu.alembic_version`.
  * **Scoped Reader Roles (`bmr_<56-hex-sha256>`):** Per-scope `LOGIN` roles mapped to `(tenant, repository, issue, agent)`. Granted `SELECT` **only** on their own scope's approved rows in `recall_files` and matching `recall_file_segments` enforced via `FORCE ROW LEVEL SECURITY` policies keyed to PostgreSQL `session_user`. Cannot mutate data, read `resources`, read `alembic_version`, or inspect other scopes.
  * **Scoped Writer Roles (`bmw_<56-hex-sha256>`):** Per-scope `LOGIN` roles used exclusively by the root-supervised `verified-memory-authority` Python worker. Permitted only to `INSERT` scoped `recall_files` and `recall_file_segments` and `UPDATE (content, description, embedding, updated_at)` on their own scope's rows. Prohibited from `DELETE`, `TRUNCATE`, DDL, role management, or cross-scope access.

### 3.3 Extensions, Authentication Model, and `systemd` Ordering
* **Enabled Extensions:**
  * `vector` (`percona-postgresql-18-pgvector`, version `0.8.1`) installed in `public` schema to store and query 768-dimensional embeddings generated by `nomic-embed-text`.
  * `percona-postgresql-contrib`, `pgaudit` (`percona-postgresql-18-pgaudit`), and `pg_stat_monitor` available from the Percona 18 distribution.
* **Local Authentication Model:**
  * **Unix Domain Socket (`/run/postgresql`, port `5433`):** Uses `peer` authentication (`local all all peer map=...`) governed by `/etc/postgresql/18/main/pg_ident.conf`. OS-level user mappings strictly bind OS `root` (running `verified-memory-authority.service`) to `postgres` and authorized `bmw_*` / `bmr_*` scoped roles, while unprivileged `bridge` shells have no mapping to privileged writer roles.
  * **Loopback TCP (`127.0.0.1:5433` / `::1:5433`):** Uses `scram-sha-256` password authentication (`host all all 127.0.0.1/32 scram-sha-256`), rejecting all non-loopback interfaces.
* **`systemd` Ordering:**
  * `postgresql.service` starts before any memory- or database-dependent daemon.
  * `agent-bridge.service`, `memu.service`, and `verified-memory-authority.service` declare `After=postgresql.service` (and `Requires=postgresql.service` where database availability is mandatory at startup).

---

## 4. `systemd` Hardening & Execution Standards

All custom unit files live in `/etc/systemd/system/` on Ubuntu 26.04 and adhere to the Resolute security architecture (AppArmor confinement, `NoNewPrivileges`, read-only filesystem mounts, and kernel credential passing).

### Standard Unit Template

```ini
[Unit]
Description=<Service Description>
After=network-online.target op-connect.service postgresql.service
Wants=network-online.target op-connect.service

[Service]
Type=simple
User=<service-user>
Group=<service-group>
UMask=0077
WorkingDirectory=/opt/services/<service-name>

# Filesystem & Privilege Sandboxing
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
LockPersonality=yes
RestrictNamespaces=yes
CapabilityBoundingSet=

# Explicit Writable Allowlist (all other paths remain read-only)
ReadWritePaths=/opt/state/services/<service-name> /opt/cache/services/<service-name>

# Environment & Secret Injection
Environment=NODE_ENV=production
EnvironmentFile=/opt/secrets/<service-name>.env
LoadCredentialEncrypted=op_connect_token:/etc/credstore.encrypted/<service-name>.op_token

ExecStart=/opt/services/<service-name>/bin/start
Restart=on-failure
RestartSec=5

# Structured Journald Logging
StandardOutput=journal
StandardError=journal
SyslogIdentifier=<service-name>

[Install]
WantedBy=multi-user.target
```

### Directive Standards
* **`ProtectSystem=strict` & `ReadWritePaths=`:** Mounts the entire OS hierarchy read-only except `/dev`, `/proc`, `/sys`, and the explicit directories listed in `ReadWritePaths=` (or `systemd`-managed `StateDirectory=` / `RuntimeDirectory=`). Code checkouts under `/opt/services/` and `/var/lib/bridge-memory-authority-code/` remain immutable at runtime.
* **`ProtectHome=`:** Set to `yes` (or `tmpfs`) for isolated daemons so `/home` and `/root` are inaccessible. Units that must read canonical job ledgers or SSH keys under `/home/bridge` (`agent-bridge.service`, `verified-memory-authority.service`, and `agent-connect.service` if SSH keys remain in `/home/bridge/.ssh`) use `ProtectHome=read-only`.
* **`PrivateTmp=yes` & `NoNewPrivileges=yes`:** Provisions an isolated mount namespace for `/tmp` and `/var/tmp` and sets `PR_SET_NO_NEW_PRIVS` so service processes and children cannot escalate privileges via setuid/setgid binaries or filesystem capabilities.
* **`EnvironmentFile=` vs. `LoadCredential=` / `LoadCredentialEncrypted=`:**
  * Non-secret configuration flags use `Environment=` or `EnvironmentFile=`.
  * Secrets (`OP_CONNECT_TOKEN`, database credentials, JWT secrets) are **never** placed in unit `Environment=` directives (which are readable across D-Bus IPC). They are injected via `LoadCredential=` / `LoadCredentialEncrypted=` (exposed read-only in non-swappable memory under `$CREDENTIALS_DIRECTORY`) or root-owned `0600` files in `/opt/secrets/` resolved at runtime via `op run` / `op inject` against `127.0.0.1:8080`.
* **`journald` Logging:** Services write structured logs to stdout/stderr (`StandardOutput=journal`, `StandardError=journal`) with a dedicated `SyslogIdentifier=`, granting an implicit `After=systemd-journald.socket` ordering and centralized retention.

---

## 5. Service Health & Debugging Commands

All verification commands below are read-only and safe to execute during live operations.

### 5.1 `systemd` Unit State & Effective Security Configuration

```bash
# Check active state, MainPID, user/group, and memory/CPU accounting across core units
systemctl status postgresql.service docker.service op-connect.service \
  opencode-central.service openchamber.service agent-bridge.service agent-connect.service \
  memu.service verified-memory-authority.service semantic-perch-intelligence-mcp.service \
  --no-pager

# Inspect resolved unit properties and sandboxing directives
systemctl show agent-bridge.service agent-connect.service opencode-central.service openchamber.service \
  -p Id -p ActiveState -p SubState -p MainPID -p User -p Group -p WorkingDirectory -p ProtectSystem -p ReadWritePaths

# Audit effective systemd security exposure score per unit
systemd-analyze security agent-bridge.service agent-connect.service opencode-central.service openchamber.service verified-memory-authority.service
```

### 5.2 `journalctl` Log Inspection

```bash
# Tail recent logs for individual services without truncation
sudo journalctl -u agent-bridge.service -n 100 --no-pager
sudo journalctl -u agent-connect.service -n 100 --no-pager
sudo journalctl -u opencode-central.service -n 100 --no-pager
sudo journalctl -u openchamber.service -n 100 --no-pager
sudo journalctl -u verified-memory-authority.service -n 100 --no-pager
sudo journalctl -u postgresql@18-main.service -n 100 --no-pager

# Filter warnings and errors across all managed units since current boot
sudo journalctl -b -p warning..err --no-pager
```

### 5.3 Network Socket & Loopback Binding Verification (`ss`)

```bash
# Verify listening TCP ports (confirm 127.0.0.1 binding for 4096, 5433, 8080, 8081, 8788, 3000)
ss -tlpn

# Verify listening Unix domain sockets (/run/postgresql/.s.PGSQL.5433, /run/docker.sock, /run/bridge-memory-authority/bridge.sock)
ss -xlpn
```

### 5.4 Percona PostgreSQL 18 & `pgvector` Inspection (`psql`)

```bash
# Verify PostgreSQL 18 server version, port 5433, and pgvector extension
sudo -u postgres psql -p 5433 -d agent_memory -c "SELECT version();"
sudo -u postgres psql -p 5433 -d agent_memory -c "\dx vector"

# Inspect memu schema tables, owners, and forced RLS status
sudo -u postgres psql -p 5433 -d agent_memory -c "
SELECT n.nspname AS schema, c.relname AS table, pg_get_userbyid(c.relowner) AS owner,
       c.relrowsecurity AS rls_enabled, c.relforcerowsecurity AS force_rls
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'memu' AND c.relkind = 'r'
ORDER BY c.relname;"

# Verify unprivileged bridge role cannot read or write memu tables
sudo -u postgres psql -p 5433 -d agent_memory -c "
SELECT has_schema_privilege('bridge', 'memu', 'USAGE') AS usage,
       has_table_privilege('bridge', 'memu.recall_files', 'SELECT') AS select_priv,
       has_table_privilege('bridge', 'memu.recall_files', 'INSERT') AS insert_priv;"
```

### 5.5 Loopback HTTP, Container & `agent-connect` Health Checks

```bash
# agent-bridge health endpoint
curl --fail --silent --show-error --max-time 5 http://127.0.0.1:8788/health

# opencode central server health/config check
curl --fail --silent --show-error --max-time 5 http://127.0.0.1:4096/global/health

# agent-connect active route state (read-only)
CHAT_DIR=/opt/state/services/agent-connect node /opt/services/agent-connect/router/cli-router.mjs routes --json

# 1Password Connect API & Sync container health (loopback)
curl --fail --silent --show-error --max-time 5 http://127.0.0.1:8080/health
curl --fail --silent --show-error --max-time 5 http://127.0.0.1:8081/health
docker compose -f /opt/services/1password-connect/docker-compose.yml ps

# Local Ollama embedding endpoint readiness for memU
curl --fail --silent --show-error --max-time 5 http://127.0.0.1:11434/api/tags
```
