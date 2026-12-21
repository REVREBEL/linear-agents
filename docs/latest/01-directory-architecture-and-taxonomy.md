# Ubuntu 26.04 Host Directory Architecture & Workload Taxonomy

This specification defines the production filesystem layout, ownership model, secret custody, and workload classification rules for a headless **Ubuntu 26.04 LTS (Resolute Raccoon)** server. The architecture consolidates the `agent-bridge` orchestration platform, shared developer toolchains, and domain agent identities under a single `/opt` root while preserving strict OS-managed boundaries for `systemd`, Percona Distribution for PostgreSQL 18, Docker, `snap`, and site-specific `/srv` and `/var/lib` workloads.

---

## 1. Architecture Overview

### 1.1 Single-Root `/opt` Consolidation & Lifecycle Separation
The host consolidates all `agent-bridge` platform components, shared language toolchains, secret custody, durable agent/service state (including service-specific configuration), and shared caches under `/opt/`. Rather than mixing binaries, mutable databases, and disposable caches in a single folder, `/opt` is partitioned into seven flat top-level buckets—each mapped to a single FHS 3.0 lifecycle tier (`Static/Immutable`, `Config`, `Durable State`, `Disposable Cache`, or `Ephemeral Runtime`).

Because `systemd` v259 directory directives (`StateDirectory=`, `ConfigurationDirectory=`, `CacheDirectory=`) only provision paths under `/var/lib/`, `/etc/`, and `/var/cache/`, all `/opt` directories and POSIX ACLs are provisioned declaratively via `/etc/tmpfiles.d/10-opt-platform.conf` and `/etc/sysusers.d/10-opt-platform.conf`. Service units enforce `ProtectSystem=strict` and `ProtectHome=yes`, granting explicit `ReadWritePaths=` only to their assigned `/opt/state/` and `/opt/cache/` subdirectories while using `RuntimeDirectory=` for ephemeral `/run/` sockets and PIDs.

### 1.2 Access Model: 1 Human Operator + AI Helpdesk + `agent-bridge`
The server operates under a three-tier trust model tailored for a single human administrator supported by AI helpdesk workflows (ChatGPT and Gemini) and the `agent-bridge` orchestration domain:

- **Human Operator (`<admin>`, `UID 1000`):** Holds `sudo` privileges via Ubuntu 26.04's default `sudo-rs` implementation, belongs to `sshlogin` (enforced by `AllowGroups sshlogin` in `/etc/ssh/sshd_config`) and `bridge-ops`, and maintains personal interactive dotfiles in `/home/<admin>/` (`DIR_MODE=0750` in `/etc/adduser.conf`). The `root` account is locked.
- **`agent-bridge` Domain & Service Accounts (`UID 100–999`):** Central daemons (`agent-bridge`, `opencode`, `openchamber`, `memu`, `perch-mcp`) run under dedicated locked system accounts (`u!` in `sysusers.d`, shell `/usr/sbin/nologin`). Domain agents (`codex`, `gemini`, `kilo`, `qwen`, `mistral`) execute under the `agent-bridge` domain with isolated `0700` state directories under `/opt/state/agents/`.
- **Single-Operator & Service State Consolidation:** Service configuration and durable runtime state are consolidated together under `/opt/state/services/<svc>/` rather than maintaining a separate `/opt/config/` service layer, avoiding symlink friction for monolithic apps that write settings, auth, and runtime data into a single directory. Live bootstrap credentials (`1password-credentials.json`, per-service `OP_CONNECT_TOKEN` files) reside in `/opt/secrets/` (`0700 root:root`), while domain agent OAuth tokens reside in `/opt/state/agents/` (`0700 agent-bridge:agent-bridge`).

### 1.3 Environment & `PATH` Consistency (OpenSSH + `systemd`)
Ubuntu 26.04 OpenSSH ignores `~/.pam_environment`, and `systemd` system units do not load shell startup files and default to a fixed `$PATH` of `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin`. To guarantee identical binary resolution and toolchain behavior across interactive SSH logins and non-interactive `systemd` units:

- **`/opt/bin/` as the Single `PATH` Entrypoint:** Every shared toolchain binary, agent CLI, and custom launcher is exposed via symlink or wrapper in `/opt/bin/`. Both `/etc/environment` (for PAM/SSH) and `/etc/systemd/system.conf.d/10-opt.conf` (`DefaultEnvironment=`) prepend `/opt/bin` to `PATH` alongside non-secret tool roots (`VOLTA_HOME`, `BUN_INSTALL`, `CARGO_HOME`, `RUSTUP_HOME`, `DOTNET_ROOT`, `UV_PYTHON_INSTALL_DIR`, `UV_TOOL_DIR`, `UV_TOOL_BIN_DIR`, `GOPATH`, `GOMODCACHE`, `GOCACHE`).
- **No Global `XDG_*_HOME` Overrides:** `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` are never set globally, preventing human operator and agent identities from colliding. `pam_systemd(8)` manages `XDG_RUNTIME_DIR` per user at `/run/user/$UID`.

### 1.4 Strict OS-Managed & FHS Exceptions Outside `/opt`
Only components mandated by Ubuntu 26.04 packages, `systemd`, AppArmor confinement, or FHS site-data boundaries live outside `/opt`:
- **`systemd`, PAM & AppArmor:** `/etc/systemd/system/`, `/etc/systemd/system.conf.d/`, `/etc/sysusers.d/`, `/etc/tmpfiles.d/`, `/etc/apparmor.d/`, and `/etc/environment`.
- **Ephemeral Runtime:** `/run/` (`tmpfs`, including `RuntimeDirectory=` service sockets and `/run/user/$UID`).
- **Percona Distribution for PostgreSQL 18:** `/usr/lib/postgresql/18/bin/`, `/etc/postgresql/18/`, `/var/lib/postgresql/18/main/`, and `/var/run/postgresql` (port `5433`, database `agent_memory`, `pgvector` `0.8.1`).
- **Docker Engine & `snap`:** `/var/lib/docker/`, `/etc/docker/`, `/run/docker.sock` (`docker` group restricted to `<admin>`); `/snap/`, `/var/snap/`, and `~/snap/` (confined by `snapd` and AppArmor).
- **Standalone Apps, Client Repos & Ephemeral Workstreams:** `/srv/apps/` (non-bridge host applications), `/srv/repos/` (persistent client repositories), `/var/lib/opencode/worktrees/` and `/var/lib/agent-bridge/worktrees/` (ephemeral orchestrator clones/worktrees), and `/home/<admin>/` (human operator personal state).

---

## 2. Master Directory Tree

### 2.1 Consolidated `/opt` Hierarchy
The `/opt` hierarchy organizes all `agent-bridge` services, shared developer toolchains, secrets, durable state (including service configs), disposable caches, and collaborative platform workspaces into seven flat top-level buckets:

```text
/opt/
├── bin/                                    # Single shared PATH entrypoint (symlinks & wrappers)
├── tools/                                  # Shared developer toolchains & host ops scripts (read-only)
│   ├── uv/                                 # Python version & tool manager (python/, tools/)
│   ├── volta/                              # Node.js / JS toolchain version manager
│   ├── bun/                                # Bun runtime & global binary install root
│   ├── rust/                               # Shared Rust toolchain (cargo/, rustup/)
│   ├── go/                                 # Go SDK & shared GOPATH (bin/, pkg/)
│   ├── dotnet/                             # .NET SDK & runtime root
│   ├── gcloud/                             # Google Cloud SDK binaries
│   └── scripts/                            # Reusable host-level operator & backup scripts
├── services/                               # Immutable service code & deployment checkouts
│   ├── 1password-connect/                  # docker-compose.yml for op-connect-api & op-connect-sync
│   ├── agent-bridge/                       # Deployed immutable agent-bridge service release
│   ├── agent-connect/                      # Agent-Connect local conversation router
│   ├── memu/                               # MemU service code & Python 3.13 .venv
│   ├── openchamber/                        # OpenChamber server frontend/orchestrator
│   ├── opencode/                           # Central shared OpenCode server
│   └── semantic-perch-intelligence-mcp/    # Read-only MCP deployment checkout & build
# (Service configs & op:// templates live directly under /opt/state/services/<svc>/;
#  system-wide Qwen defaults use /etc/qwen-code/; shared Zsh repo lives at /opt/config/zsh if present)
├── secrets/                                # Root/service-owned 0600 credentials & Connect tokens
│   ├── 1password-connect/                  # 1password-credentials.json (0600, mounted :ro)
│   ├── agent-bridge.env                    # OP_CONNECT_HOST + scoped OP_CONNECT_TOKEN (0600)
│   ├── memu.env                            # Scoped OP_CONNECT_TOKEN / PG peer config (0600)
│   ├── openchamber.env                     # Scoped OP_CONNECT_TOKEN (0600)
│   ├── opencode.env                        # Scoped OP_CONNECT_TOKEN (0600)
│   └── perch-mcp.env                       # Scoped OP_CONNECT_TOKEN (0600)
├── state/                                  # Durable state (backed up)
│   ├── services/                           # Service-owned durable state & config
│   │   ├── 1password-connect/              # Shared Connect sync volume (data/, UID 999)
│   │   ├── agent-bridge/                   # Authoritative job ledger, checkpoints & context/
│   │   ├── agent-connect/                  # Conversation router state
│   │   ├── memu/                           # MemU config & op:// env templates
│   │   ├── openchamber/                    # OPENCHAMBER_DATA_DIR & OPENCHAMBER_CHATS_DIR
│   │   ├── opencode/                       # OPENCODE_DATA_DIR & config/ (OPENCODE_CONFIG_DIR)
│   │   └── semantic-perch-intelligence-mcp/# Mutable MCP runtime state & op:// templates
│   └── agents/                             # Domain agent identity-scoped auth & sessions (0700)
│       ├── codex/                          # CODEX_HOME (auth.json, config.toml, sessions, SQLite)
│       ├── gemini/                         # GEMINI_CLI_HOME (oauth_creds.json, settings.json, history)
│       ├── kilo/                           # Kilo XDG_CONFIG_HOME & auth state
│       ├── mistral/                        # VIBE_HOME (config.toml, .env, sessions, logs)
│       ├── qwen/                           # Per-agent Qwen auth & state
│       └── cli-auth/                       # Per-agent isolated CLI creds (gh/, gcloud/, rclone/, op/, duckdb/)
├── cache/                                  # Disposable, rebuildable caches (excluded from backups)
│   ├── uv/                                 # UV_CACHE_DIR
│   ├── pnpm-store/                         # Trusted shared pnpm content-addressable store
│   ├── bun/                                # BUN_INSTALL_CACHE_DIR
│   ├── go/                                 # GOMODCACHE & GOCACHE
│   ├── nuget/                              # NUGET_PACKAGES
│   ├── chrome-jobs/                        # Isolated --user-data-dir profiles for headless automation
│   └── services/                           # Service-specific rebuildable caches (opencode/, etc.)
└── workspaces/                             # Collaborative agent-bridge Git repositories
    ├── linear-agents/                      # Primary agent-bridge development checkout
    └── linear-agents-worktrees/            # Active developer worktrees for agent-bridge
```

### 2.2 OS-Managed & FHS-Mandated Paths Outside `/opt`
The following paths remain outside `/opt` to satisfy Ubuntu 26.04 package management, `systemd` primitives, AppArmor confinement, and FHS site-data boundaries:

- **`/etc/systemd/system/` & `/etc/systemd/system.conf.d/`:** `systemd` service units (`agent-bridge.service`, `op-connect.service`, `opencode.service`, `openchamber.service`, `memu.service`, `verified-memory-authority.service`) and global `DefaultEnvironment=` drop-in (`10-opt.conf`).
- **`/etc/sysusers.d/` & `/etc/tmpfiles.d/`:** Declarative system user/group definitions (`10-opt-platform.conf`) and directory/ACL provisioning (`10-opt-platform.conf`).
- **`/etc/apparmor.d/` & `/etc/environment`:** AppArmor local overrides (`/etc/apparmor.d/local/`) and PAM login environment variables.
- **`/etc/postgresql/18/` & `/var/lib/postgresql/18/`:** Percona Distribution for PostgreSQL 18 (`18/main` cluster on port `5433`, database `agent_memory` with `pgvector` `0.8.1`).
- **`/var/lib/docker/` & `/etc/docker/`:** Docker Engine daemon state and configuration.
- **`/run/`:** Ephemeral `tmpfs` runtime sockets (`docker.sock`, `/var/run/postgresql`, `RuntimeDirectory=` service sockets, and `/run/user/$UID` via `pam_systemd`).
- **`/snap/`, `/var/snap/`, `~/snap/`:** Ubuntu `snapd` packages and AppArmor-confined snap state.
- **`/srv/apps/`:** Standalone host-deployed applications independent of `agent-bridge` (`surveys/`, `postal/`, `lowdefy/`, `payload/`).
- **`/srv/repos/`:** Persistent client application repositories.
- **`/var/lib/opencode/worktrees/` & `/var/lib/agent-bridge/worktrees/`:** Ephemeral orchestrator clones and Git worktrees created per PR task and removed after merge.
- **`/home/<admin>/`:** Single human operator home directory (`0750`), holding personal SSH keys, shell history, `~/.vscode-server/`, and personal CLI auth.

---

## 3. Directory Definitions & Ownership Matrix

Every directory in the architecture enforces a crisp boundary between what it owns and what it explicitly excludes, paired with its lifecycle tier and canonical POSIX ownership and permissions.

### 3.1 `/opt` Entrypoint & Shared Toolchains (`/opt/bin`, `/opt/tools`)
The `/opt/bin` and `/opt/tools` hierarchies provide read-only, system-wide developer tools and operator scripts shared identically across SSH logins and `systemd` services.

| Exact Path | Owns | Does Not Own | State Lifecycle Tier | Owner / Group / Mode & ACL |
| :--- | :--- | :--- | :--- | :--- |
| `/opt/bin` | Symlinks and thin launcher wrappers for all shared developer tools, agent CLIs, `op`, and service binaries. | Heavy runtime trees, libraries, caches, or secret files. | `Static/Immutable` | `root:root`, `0755` |
| `/opt/tools` | Shared read-only language toolchains (`uv`, `volta`, `bun`, `rust`, `go`, `dotnet`, `gcloud`) and host-level operator scripts (`scripts/`). | Per-project dependencies (`node_modules`, `.venv`), user credentials, or mutable caches. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/tools/uv` | `uv`-managed Python interpreters (`UV_PYTHON_INSTALL_DIR`) and shared tools (`UV_TOOL_DIR`). | Project virtual environments or `UV_CACHE_DIR` downloads. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/tools/volta` | Shared `VOLTA_HOME` Node.js, npm, and yarn shims and toolchains. | Project `node_modules` or per-user npm auth tokens. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/tools/bun` | Shared `BUN_INSTALL` runtime and global binary root. | `BUN_INSTALL_CACHE_DIR` hardlink cache or project `node_modules`. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/tools/rust` | Shared `CARGO_HOME` (`/opt/tools/rust/cargo`) and `RUSTUP_HOME` (`/opt/tools/rust/rustup`). | Personal crates.io publishing credentials (`credentials.toml`). | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/tools/go` | Shared Go SDK binaries and `GOPATH` tool binaries. | `GOMODCACHE` or `GOCACHE` build artifacts. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/tools/dotnet` | Shared `DOTNET_ROOT` SDKs and runtimes. | `NUGET_PACKAGES` cache or `DOTNET_CLI_HOME` user state. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/tools/gcloud` | Shared Google Cloud SDK CLI binaries and libraries. | Active credentials or `CLOUDSDK_CONFIG` auth state. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/tools/scripts` | Reusable host-level maintenance, backup, and `pgBackRest` operator scripts. | Application-specific migrations or ephemeral setup scripts. | `Static/Immutable` | `root:bridge-ops`, `0755` |

### 3.2 `/opt/services` and `/opt/secrets`
Service deployments are split across immutable code (`/opt/services`), root-isolated bootstrap credential custody (`/opt/secrets`), and service-owned configuration + durable state (`/opt/state/services`).

| Exact Path | Owns | Does Not Own | State Lifecycle Tier | Owner / Group / Mode & ACL |
| :--- | :--- | :--- | :--- | :--- |
| `/opt/services` | Read-only deployment checkouts, `docker-compose.yml` definitions, and service `.venv`s. | Mutable state, `.env` secrets, or developer working copies. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/services/1password-connect` | Non-secret `docker-compose.yml` binding `op-connect-api` (`127.0.0.1:8080`) and `op-connect-sync` (`127.0.0.1:8081`). | `1password-credentials.json` or sync volume data. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/services/agent-bridge` | Deployed, immutable `agent-bridge` release checkout and scripts. | Job ledgers, developer working copies, or `.env` secrets. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/services/agent-connect` | Deployed `agent-connect` local conversation router code. | Router state or conversation logs. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/services/memu` | MemU service code and Python 3.13 `.venv`. | PostgreSQL cluster data or `DATABASE_URL` credentials. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/services/openchamber` | OpenChamber server frontend/orchestrator application code. | `OPENCHAMBER_DATA_DIR`, `OPENCHAMBER_CHATS_DIR`, or UI passwords. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/services/opencode` | Central shared OpenCode server binary/runtime package. | `OPENCODE_CONFIG_DIR`, `OPENCODE_DATA_DIR`, or JWT secrets. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/services/semantic-perch-intelligence-mcp` | Admin-deployed, read-only MCP build and `.venv`. | Mutable runtime state, developer working copy, or `.env` secrets. | `Static/Immutable` | `root:bridge-ops`, `0755` |
| `/opt/secrets` | Root/service-owned `0600` `EnvironmentFile=` files (`*.env`), `systemd-creds` encrypted files, and `1password-connect/1password-credentials.json` (mounted `:ro`). | Non-secret configs, source code, or anything readable by AI helpdesk or untrusted agents. | `Config` (Restricted) | `root:root`, `0700` (files `0600`) |

### 3.3 `/opt/state`, `/opt/cache`, and `/opt/workspaces`
Mutable `/opt` data is divided into backed-up durable state (`/opt/state`), rebuildable caches excluded from backups (`/opt/cache`), and collaborative `agent-bridge` Git repositories (`/opt/workspaces`).

| Exact Path | Owns | Does Not Own | State Lifecycle Tier | Owner / Group / Mode & ACL |
| :--- | :--- | :--- | :--- | :--- |
| `/opt/state` | Parent root for all durable, backed-up service and domain-agent state under `/opt`. | Static binaries, disposable caches, or client repositories. | `Durable State` | `root:bridge-ops`, `0755` |
| `/opt/state/services` | Parent directory for service-owned durable state subdirectories. | Shared agent auth or rebuildable package caches. | `Durable State` | `root:bridge-ops`, `0755` |
| `/opt/state/services/1password-connect` | Shared 1Password Connect `data/` sync volume mounted to `/home/opuser/.op/data`. | `1password-credentials.json` or `docker-compose.yml`. | `Durable State` | `999:<gid>` (`opuser`), `0750` |
| `/opt/state/services/agent-bridge` | Authoritative `agent-bridge` job ledger, durable checkpoints, and published `context/` templates. | Ephemeral worktrees or agent OAuth tokens. | `Durable State` | `agent-bridge:bridge-ops`, `0750` |
| `/opt/state/services/openchamber` | `OPENCHAMBER_DATA_DIR` (settings, auth, `environment.json`) and `OPENCHAMBER_CHATS_DIR` (`chats/`). | OpenChamber static code or `opencode` server state. | `Durable State` | `openchamber:openchamber`, `0750` |
| `/opt/state/services/opencode` | Central `OPENCODE_DATA_DIR` server state, SQLite storage, and `config/` (`OPENCODE_CONFIG_DIR`). | Human operator personal `~/.config/opencode/` CLI runs. | `Durable State` | `opencode:opencode`, `0750` |
| `/opt/state/agents` | Domain agent private state (`codex/`, `gemini/`, `kilo/`, `mistral/`, `qwen/`, `cli-auth/`), holding `auth.json`, `oauth_creds.json`, `VIBE_HOME`, and isolated CLI tokens. | Shared binaries, human operator personal auth, or repository checkouts. | `Durable State` | `agent-bridge:agent-bridge`, `0700` |
| `/opt/cache` | Rebuildable package caches (`uv/`, `pnpm-store/`, `bun/`, `go/`, `nuget/`), `chrome-jobs/` profiles, and `services/` caches. Excluded from backups. | Durable databases, secrets, or source code. | `Disposable Cache` | `root:bridge-ops`, `0755` |
| `/opt/cache/pnpm-store` | Trusted shared `pnpm` content-addressable store (`XDG_RUNTIME_DIR` used for locks; `frozenStore` for agents). | Untrusted write access or durable state. | `Disposable Cache` | `root:bridge-ops`, `0755` |
| `/opt/workspaces` | Collaborative `agent-bridge` Git checkouts (`linear-agents/`) and developer worktrees (`linear-agents-worktrees/`). | Client app repos, standalone host apps, or live `.env` secrets. | `Durable State` | `root:bridge-ops`, `2775` + `d:g:bridge-ops:rwX,g:bridge-ops:rwX` |
| `/opt/workspaces/linear-agents` | Primary `agent-bridge` development repository checkout. | Deployed immutable service code (`/opt/services/agent-bridge/`). | `Durable State` | `root:bridge-ops`, `2775` + `bridge-ops` ACL |
| `/opt/workspaces/linear-agents-worktrees` | Active human/agent development worktrees for `linear-agents`. | Ephemeral per-PR orchestrator clones for external repos. | `Durable State` | `root:bridge-ops`, `2775` + `bridge-ops` ACL |

### 3.4 OS-Managed & FHS Directories Outside `/opt`
System-managed daemons, FHS site-specific applications, client repositories, and ephemeral orchestrator workstreams reside in their canonical Ubuntu paths outside `/opt`.

| Exact Path | Owns | Does Not Own | State Lifecycle Tier | Owner / Group / Mode & ACL |
| :--- | :--- | :--- | :--- | :--- |
| `/etc/postgresql/18/` & `/var/lib/postgresql/18/` | Percona Distribution for PostgreSQL 18 (`18/main` cluster, port `5433`, `agent_memory` DB, `pgvector` `0.8.1`). | Application Python `.venv`s or `/opt` service configs. | `Config` / `Durable State` | `postgres:postgres`, `0750` / `0700` |
| `/var/lib/docker/` & `/etc/docker/` | Docker Engine images, containers, volumes, and daemon config. | Custom `docker-compose.yml` project trees or `1password-credentials.json`. | `Config` / `Durable State` | `root:root`, `0710` / `0755` |
| `/run/` | `systemd` `RuntimeDirectory=` service sockets, `/var/run/postgresql`, `/run/docker.sock`, and `/run/user/$UID`. | Persistent files across reboots. | `Ephemeral Runtime` | `root:root`, `0755` (`0700` per-user) |
| `/snap/` & `/var/snap/` | Ubuntu `snapd` packages and confined snap daemon state. | Custom `/opt` tools or services. | `Static/Immutable` / `Durable State` | `root:root` (AppArmor-confined) |
| `/srv/apps/` | Standalone server applications independent of `agent-bridge` (`surveys/`, `postal/`, `lowdefy/`, `payload/`). | `agent-bridge` services or shared toolchains. | `Static/Immutable` / `Durable State` | `root:bridge-ops`, `0755` |
| `/srv/repos/` | Persistent client application Git repositories. | Ephemeral orchestrator worktrees or platform secrets. | `Durable State` | `root:bridge-ops`, `2775` + `bridge-ops` ACL |
| `/var/lib/opencode/worktrees/` & `/var/lib/agent-bridge/worktrees/` | Ephemeral orchestrator clones and Git worktrees created per PR task and deleted after merge. | Persistent client repos or `agent-bridge` core code. | `Durable State` (Transient) | `opencode:opencode` / `agent-bridge:agent-bridge`, `0750` |
| `/home/<admin>/` | Human operator personal SSH keys, shell history, `~/.vscode-server/`, and personal CLI auth. | Shared service state or `agent-bridge` domain agent tokens. | `Durable State` | `<admin>:<admin>`, `0750` |

---

## 4. Workload Classification Rubric

Every software component, binary, or data directory on the host is assigned to **exactly one** workload class by evaluating the following decision tree from top to bottom:

1. **Is it installed inside a repository's own dependency tree (`node_modules/`, `.venv/`, `.next/`, `.turbo/`)?**
   Assign to **Project-Scoped Exclusions**. It lives inside its repository under `/opt/workspaces/` or `/srv/repos/` and never receives a host-level root. *Examples:* `nextjs-nodejs`, `turborepo`, `pandas_gbq`.
2. **Is it an OS-managed package system, container daemon, or host database engine?**
   Assign to **OS-Managed Exceptions**. It remains in native Ubuntu/Percona paths outside `/opt`. *Examples:* `snap`, `docker`, `percona-postgresql-18`.
3. **Is it a standalone server application or client repository unrelated to `agent-bridge`?**
   Assign to **Site Applications & Client Repos**. Standalone server apps live in `/srv/apps/`; client repositories live in `/srv/repos/`. *Examples:* `surveys`, `postal`, `lowdefy`, `payload`.
4. **Does it run continuously as a background daemon, listen on a socket/port, or require `systemd` lifecycle management?**
   Assign to **Services**. Immutable code lives in `/opt/services/<svc>/`, service config and durable state live together in `/opt/state/services/<svc>/` (or `/var/lib/postgresql/` for `memu`), bootstrap tokens live in `/opt/secrets/<svc>.env` (or `LoadCredentialEncrypted=`), and runtime sockets live in `/run/<svc>/`. *Examples:* `opencode`, `openchamber`, `agent-bridge`, `agent-connect`, `memu`, `semantic-perch-intelligence-mcp`, `1password-connect`.
5. **Does it hold OAuth tokens, API keys, or session history scoped to a specific AI agent or CLI identity?**
   Assign to **Agent Homes** (Identity-Scoped Private State). The shared binary lives in `/opt/bin/` (Global Tools), while private auth and session state live in `/opt/state/agents/<id>/` (`0700`) via explicit env vars (`CODEX_HOME`, `GEMINI_CLI_HOME`, `VIBE_HOME`, `GH_CONFIG_DIR`, `CLOUDSDK_CONFIG`, `RCLONE_CONFIG_DIR`, `OP_CONFIG_DIR`). *Examples:* `codex`, `gemini`, `kilo`, `qwen`, `mistral`, and per-agent `gh`/`gcloud`/`rclone`/`op`/`duckdb` profiles.
6. **Is it a shared, admin-maintained orchestration launcher, template, or cross-agent skill?**
   Assign to **Agent Tools**. Launchers live in `/opt/bin/`, reusable host scripts in `/opt/tools/scripts/`, and context/skill definitions in `/opt/state/services/agent-bridge/context/` or `/opt/state/services/opencode/config/skills/`. *Examples:* `agent-context`, `agent-exec`, `opencode` shared skills.
7. **Is it a collaborative Git repository actively developed by the human operator and `agent-bridge`?**
   Assign to **Shared Workspaces**. Persistent platform checkouts live in `/opt/workspaces/` (`2775`, `bridge-ops` ACL); ephemeral per-PR task clones live in `/var/lib/opencode/worktrees/` or `/var/lib/agent-bridge/worktrees/`.
8. **Otherwise (on-demand language runtime, package manager, or stateless CLI binary):**
   Assign to **Global Tools**. Shared read-only runtimes live in `/opt/tools/<tool>/`, binaries are exposed via `/opt/bin/`, and rebuildable caches live in `/opt/cache/<tool>/`. *Examples:* `pnpm`, `uv`, `volta`, `bun`, `cargo`, `rustup`, `go`, `dotnet`, `starship`.

The table below illustrates how representative components resolve through this rubric into concrete host paths and override mechanisms:

| Component Example | Assigned Class | Host Location(s) | Key Env / Directive Mechanism |
| :--- | :--- | :--- | :--- |
| **`opencode`** | Services | Code: `/opt/services/opencode/`; Config & State: `/opt/state/services/opencode/` (`config/` + `OPENCODE_DATA_DIR`) | `OPENCODE_CONFIG_DIR`, `OPENCODE_DATA_DIR`, `EnvironmentFile=/opt/secrets/opencode.env`, `ProtectSystem=strict` |
| **`pnpm`** | Global Tools | Bin: `/opt/bin/pnpm`; Store: `/opt/cache/pnpm-store/` | `PNPM_HOME`, `XDG_RUNTIME_DIR` (shared store owned by `root`, `0755`, `frozenStore` for agents) |
| **`codex`** | Global Tools (bin) + Agent Homes (state) | Bin: `/opt/bin/codex`; State: `/opt/state/agents/codex/` (`0700`) | `CODEX_HOME=/opt/state/agents/codex` |
| **`nextjs-nodejs`** | Project-Scoped Exclusion | Inside `/srv/repos/<app>/node_modules/` or `/opt/workspaces/<repo>/node_modules/` | Relies on shared `volta`/`pnpm`/`bun` from `/opt/tools/` |

---

## 5. Read-Only Layout Verification

Run the following non-mutating commands as `<admin>` (using `sudo` where inspecting `0700` roots) to verify directory structure, permissions, symlink integrity, `systemd` confinement, AppArmor, 1Password Connect, and Percona PostgreSQL 18.

### 5.1 Directory Structure, Permissions & Symlink Integrity
These commands inspect top-level `/opt` ownership, verify collaborative POSIX ACLs, confirm zero dangling symlinks, and ensure no plaintext secrets sit in AI-helpdesk-inspectable directories:

```bash
# Inspect top-level /opt buckets, ownership, and POSIX modes
ls -ld /opt /opt/* /opt/state/*

# Verify POSIX ACLs on collaborative /opt/workspaces and /srv/repos
getfacl -p /opt/workspaces /srv/repos

# Confirm zero dangling symlinks across /opt and /home
find /opt /home -xtype l

# Verify no plaintext secrets exist in shared workspaces or client repos
find /opt/workspaces /srv/repos -maxdepth 4 \( -name ".env*" -o -name "*.pem" -o -name "credentials.db" -o -name "1password-credentials.json" \)
```

### 5.2 Declarative `systemd` Provisioning, Unit Confinement & `PATH`
These commands validate `tmpfiles.d`/`sysusers.d` definitions, verify `systemd` unit syntax and security scores, and confirm uniform `PATH` resolution under a stripped service environment:

```bash
# Dry-run tmpfiles.d and sysusers.d without mutating the filesystem
systemd-tmpfiles --cat-config /etc/tmpfiles.d/10-opt-platform.conf
systemd-sysusers --cat-config /etc/sysusers.d/10-opt-platform.conf

# Validate systemd unit syntax and sandboxing posture
systemd-analyze verify /etc/systemd/system/*.service
systemd-analyze security agent-bridge.service opencode.service openchamber.service memu.service

# Confirm identical PATH and tool resolution across non-interactive service and SSH environments
sudo -u agent-bridge env -i PATH=/opt/bin:/usr/local/bin:/usr/bin:/bin which opencode codex gemini uv bun volta pnpm op
```

### 5.3 AppArmor, 1Password Connect & Percona PostgreSQL 18
These commands verify AppArmor enforcement without denials, confirm 1Password Connect loopback health, and check Percona Distribution for PostgreSQL 18 on port `5433` with `pgvector` enabled:

```bash
# Check AppArmor enforcement and confirm zero recent denials
sudo aa-status
journalctl -k -n 50 --no-pager | grep 'apparmor="DENIED"' || true

# Verify 1Password Connect loopback health (read-only)
systemctl status op-connect.service --no-pager
curl -s -o /dev/null -w "%{http_code}\n" localhost:8080/health

# Verify Percona PostgreSQL 18 cluster, port 5433, and pgvector extension
systemctl status postgresql.service --no-pager
sudo -u postgres /usr/lib/postgresql/18/bin/psql -p 5433 -d agent_memory -c "SELECT version(), extversion FROM pg_extension WHERE extname = 'vector';"
```
