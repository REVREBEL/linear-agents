# Security, 1Password Connect Secrets & Declarative Provisioning

This specification defines the identity topology, secret custody architecture, operating system confinement controls, and declarative provisioning rules for a headless **Ubuntu 26.04 LTS (Resolute Raccoon)** server. It establishes how a single human operator, AI helpdesk workflows (ChatGPT and Gemini), and the `agent-bridge` orchestration domain (including `agent-connect` and the OpenChamber review loop) coexist with strict privilege separation, loopback-bound 1Password Connect secret resolution, and self-healing `systemd` provisioning.

---

## 1. Accounts, Groups & Trust Boundaries

The server enforces separation of concerns through dedicated system identities, locked administrative defaults, and POSIX group/ACL boundaries rather than sharing a single catch-all user.

### 1.1 Operator, Service & POSIX Group Topology

The table below catalogs every human account, `systemd` system account, and POSIX group active on the host, along with its UID/GID class, login shell, and filesystem scope.

| Identity / Group | Type | UID / GID Range & Shell | Primary Responsibilities & Filesystem Access |
| :--- | :--- | :--- | :--- |
| **`<admin>`** | Human Operator | Regular user (`UID 1000–59999`), `/bin/bash` or `/usr/bin/zsh` | Interactive server administration via `sudo` (`sudo-rs`); member of `sudo`, `sshlogin`, `bridge-ops`, `docker`, and `onepassword-cli`. Home directory `/home/<admin>/` is `0750` (`DIR_MODE=0750` in `/etc/adduser.conf`). |
| **`root`** | Superuser | `UID 0`, password locked (`passwd -l root`) | Direct SSH and console logins are disabled; administrative elevation is audited through `<admin>` invoking `sudo-rs`. |
| **`agent-bridge`** | System Account | Locked system user (`UID 100–999`), `/usr/sbin/nologin` | Runs `agent-bridge.service` and `agent-connect.service`; owns `/opt/state/services/agent-bridge/` (`0750`), `/opt/state/services/agent-connect/` (`0750` / `0700` for ABR-106), and `/opt/state/agents/` (`0700`); member of `bridge-ops` for collaborative `/opt/workspaces/` access. |
| **`opencode`** | System Account | Locked system user (`UID 100–999`), `/usr/sbin/nologin` | Runs `opencode-central.service`; owns `/opt/state/services/opencode/` (`0750`) and `/var/lib/opencode/worktrees/` (`0750`). |
| **`openchamber`** | System Account | Locked system user (`UID 100–999`), `/usr/sbin/nologin` | Runs `openchamber.service`; owns `/opt/state/services/openchamber/` (`0750`, including owner-read-only `environment.json`). |
| **`memu`** | System Account | Locked system user (`UID 100–999`), `/usr/sbin/nologin` | Runs `memu.service` with working directory `/opt/services/memu/`; authenticates to Percona PostgreSQL 18 (`agent_memory`) via local Unix socket peer mapping or Connect-injected DSN. |
| **`perch-mcp`** | System Account | Locked system user (`UID 100–999`), `/usr/sbin/nologin` | Runs `semantic-perch-intelligence-mcp.service`; owns `/opt/state/services/semantic-perch-intelligence-mcp/` (`0750`) while reading immutable code from `/opt/services/semantic-perch-intelligence-mcp/`. |
| **`postgres`** | OS Package User | System user (`UID 100–999`), `/bin/bash` | Owns Percona PostgreSQL 18 cluster `/var/lib/postgresql/18/main/` (`0700`), `/etc/postgresql/18/main/` (`0750`), and the `memu` schema (`FORCE ROW LEVEL SECURITY`). |
| **`bridge-ops`** | POSIX Group | Collaborative group | Grants read/write (`2775` `setgid` + default POSIX ACL `d:g:bridge-ops:rwX,g:bridge-ops:rwX`) across `/opt/workspaces/`, `/srv/repos/`, and `/srv/apps/` for `<admin>` and `agent-bridge`. |
| **`sshlogin`** | POSIX Group | SSH access allowlist | Enforced via `AllowGroups sshlogin` in `/etc/ssh/sshd_config`; restricts remote SSH login exclusively to `<admin>`. |
| **`docker`** | POSIX Group | Container daemon access | Grants root-equivalent access to `/run/docker.sock`; assigned exclusively to `<admin>` and strictly withheld from `agent-bridge` and all agent accounts. |
| **`onepassword-cli`** | POSIX Group | CLI execution group | Assigned via `setgid` on the `op` CLI binary (`/usr/local/bin/op`) for interactive human operator secret workflows. |
| **`pnpm-trusted`** | POSIX Group | Package store trust boundary | Optional restricted group for mutually trusted processes sharing `/opt/cache/pnpm-store/`; untrusted agent jobs are excluded and run with `frozenStore` or per-job stores. |

### 1.2 Single-Operator & AI Helpdesk Boundary

The host is operated by a single administrator (`<admin>`) supported by root-level AI helpdesk workflows. Service configurations and durable runtime state are consolidated under `/opt/state/services/<svc>/` rather than maintaining a separate `/opt/config/` service layer, while live credentials remain isolated in `/opt/secrets/` (`0700 root:root`, files `0600`), `/etc/credstore.encrypted/`, `/opt/state/agents/` (`0700 agent-bridge:agent-bridge`), and `/var/lib/bridge-memory-authority/` (`0700 root:root`). `<admin>` promotes `1password-credentials.json`, rotates `OP_CONNECT_TOKEN` files, and activates `systemd` units via `sudo-rs`.

---

## 2. 1Password Connect Server (Docker) & `op` CLI

Headless Ubuntu servers have no desktop biometric unlock, so all automated secret resolution routes through a loopback-bound **1Password Connect Server** paired with the `op` CLI.

### 2.1 Host Directory Layout, Credentials Custody & Loopback Binding

1Password Connect runs as a two-container Docker Compose stack (`1password/connect-api` and `1password/connect-sync`) managed by `op-connect.service` (`After=docker.service network-online.target`, `Requires=docker.service`).

* **Compose Definition (`/opt/services/1password-connect/docker-compose.yml`):** Non-secret, versionable Compose file (`root:bridge-ops`, `0755`). Binds `op-connect-api` strictly to `127.0.0.1:8080:8080` and `op-connect-sync` strictly to `127.0.0.1:8081:8080` so the Connect REST API is never reachable on LAN or public interfaces.
* **Shared Sync Volume (`/opt/state/services/1password-connect/data/`):** Durable host directory (`0750`, owned by container `opuser` UID `999`—displayed as `nginx` on the host—and matching container GID) bind-mounted into both containers at `/home/opuser/.op/data`. Keeping the directory itself owned by UID `999` (not `root:root`) prevents `mkdir /home/opuser/.op/data/...: permission denied` at startup. Do **not** set `XDG_DATA_HOME` to `/home/opuser/.op/data` in the container environment.
* **`1password-credentials.json` Custody (`/opt/secrets/1password-connect/1password-credentials.json`):** Generated by `op connect server create <server> --vaults <vaults>` and stored exclusively under `/opt/secrets/1password-connect/` (`0600`, owned by UID `999` and its container GID so `opuser` can read it inside the container). It is excluded from Git and mounted **read-only (`:ro`)** into both containers at `/home/opuser/.op/1password-credentials.json` (`OP_SESSION`).

The Compose baseline below (also usable as a Portainer stack on external network `docweb`) reflects the production loopback and read-only mount configuration:

```yaml
networks:
  docweb:
    name: docweb
    external: true

services:
  op-connect-api:
    hostname: op-connect-api
    container_name: op-connect-api
    image: 1password/connect-api:latest
    ports:
      - "127.0.0.1:8080:8080"
    networks:
      - docweb
    restart: unless-stopped
    environment:
      OP_SESSION: /home/opuser/.op/1password-credentials.json
      TZ: America/Los_Angeles
      OP_LOG_LEVEL: debug
    volumes:
      - "/opt/secrets/1password-connect/1password-credentials.json:/home/opuser/.op/1password-credentials.json:ro"
      - "/opt/state/services/1password-connect/data:/home/opuser/.op/data"

  op-connect-sync:
    hostname: op-connect-sync
    container_name: op-connect-sync
    image: 1password/connect-sync:latest
    ports:
      - "127.0.0.1:8081:8080"
    networks:
      - docweb
    restart: unless-stopped
    environment:
      OP_SESSION: /home/opuser/.op/1password-credentials.json
      TZ: America/Los_Angeles
      OP_LOG_LEVEL: debug
    volumes:
      - "/opt/secrets/1password-connect/1password-credentials.json:/home/opuser/.op/1password-credentials.json:ro"
      - "/opt/state/services/1password-connect/data:/home/opuser/.op/data"
```

Dependent `systemd` units (`agent-bridge.service`, `opencode-central.service`, `openchamber.service`, `memu.service`, `semantic-perch-intelligence-mcp.service`) declare `After=op-connect.service` and `Wants=op-connect.service` so startup waits for Connect availability (`OP_SYNC_TIMEOUT` defaults to `10s`).

### 2.2 Vault Structure & Least-Privilege Token Scoping

1Password Connect servers cannot access built-in `Personal`, `Private`, `Employee`, or default `Shared` vaults. Dedicated shared vaults isolate each service's blast radius, and each service receives its own read-only (`r`) bearer token provisioned via `op connect token create <token-name> --server <server> --vault <vault>:r`.

| Service | Dedicated Connect Vault / Scope | Token Permission | Resolved Secrets (Variable Names Only) |
| :--- | :--- | :--- | :--- |
| **`agent-bridge`** | `srv-agent-bridge` | Read-only (`r`) | `BRIDGE_SHARED_SECRET`, Linear OAuth client credentials, GitHub App keys |
| **`opencode`** | `srv-opencode` | Read-only (`r`) | `OPENCODE_PASSWORD`, `OPENCODE_JWT_SECRET`, upstream model provider API keys |
| **`openchamber`** | `srv-openchamber` | Read-only (`r`) | `OPENCHAMBER_UI_PASSWORD`, `OPENCODE_JWT_SECRET` |
| **`memu`** | `srv-memu` | Read-only (`r`) | `DATABASE_URL` / `MEMU_DB` (loopback DSN when TCP auth is used; local Unix socket services use PostgreSQL `peer` auth) |
| **`semantic-perch-intelligence-mcp`** | `srv-perch-mcp` | Read-only (`r`) | Upstream API keys and endpoint credentials referenced in `.env.example` |

### 2.3 Secret Injection into `systemd` Units & Human `op` CLI Usage

Environment variables declared directly in `systemd` unit `Environment=` directives or `DefaultEnvironment=` are visible to unprivileged local processes over D-Bus IPC and propagate across child processes. All secret material therefore bypasses unit `Environment=` completely:

* **Service Secret Injection:** Each unit loads `OP_CONNECT_HOST` (targeting loopback `127.0.0.1:8080`) and its scoped `OP_CONNECT_TOKEN` either through `LoadCredentialEncrypted=` (stored in `/etc/credstore.encrypted/` and exposed read-only in non-swappable memory under `$CREDENTIALS_DIRECTORY`) or via a root-owned `0600` `EnvironmentFile=/opt/secrets/<service>.env`. System services run with `KeyringMode=private` by default so kernel session keyrings are never shared across units. Services resolve `op://<vault>/<item>/<field>` templates from `/opt/state/services/<service>/` at startup using `op run` or `op inject`.
* **`agent-connect.service` Custody & SSH Boundary:** `agent-connect.service` uses `EnvironmentFile=-/opt/secrets/agent-connect.env` (`0600 root:root`) or mode `0600` `$CHAT_DIR/env` (`/opt/state/services/agent-connect/env`) for its transport and OpenCode/OpenChamber settings (`CHATGPT_TRANSPORT=ssh`, `OC_SERVER_URL`, `CH_SERVER_URL`). Under `ProtectHome=yes`, SSH config and `known_hosts` for `AGENT_CONNECT_SSH_HOST=macos` must live under `$HOME/.ssh` (`/opt/state/services/agent-bridge/.ssh`); if keys remain in `/home/bridge/.ssh`, use `ProtectHome=read-only`. ABR-106 hardened dispatch requires `0700` service-owned state roots and `0600` reply files.
* **Human Operator `op` CLI:** Installed from the official 1Password `apt` repository (`1password-cli`, GPG key at `/usr/share/keyrings/1password-archive-keyring.gpg`) or placed on `PATH` with `chgrp onepassword-cli` and `chmod g+s`. `<admin>` keeps personal CLI state in `/home/<admin>/.config/op/` (`OP_CONFIG_DIR`) and authenticates interactively or via `OP_CONNECT_HOST` when administering Connect vaults.

---

## 3. Ubuntu 26.04 OS Security Controls

Ubuntu 26.04 LTS enforces kernel-level and privilege-elevation boundaries that complement `/opt` filesystem isolation.

* **AppArmor & Unprivileged User Namespaces:** AppArmor is compiled into the Ubuntu kernel and active by default (`aa-status`). Ubuntu 26.04 enforces `kernel.apparmor_restrict_unprivileged_userns=1` alongside `kernel.unprivileged_userns_clone=1`. To permit Bubblewrap (`/usr/bin/bwrap`) sandboxing for `agent-bridge` without weakening global namespace restrictions, a dedicated boot unit (`agent-bridge-bwrap-policy.service`) loads Ubuntu's packaged `/etc/apparmor.d/bwrap-userns-restrict` profile (`apparmor_parser -r -T`), keeping `bwrap` and `unpriv_bwrap` in enforcing mode. Any local path adjustments for packaged daemons are placed in `/etc/apparmor.d/local/` or `/etc/apparmor.d/tunables/` rather than modifying vendor conffiles in `/etc/apparmor.d/`.
* **`sudo-rs` Least-Privilege Rules:** Ubuntu 26.04 ships `sudo-rs` as the default `sudo` implementation. With `root` locked, `<admin>` elevates privileges exclusively through `sudo-rs` to edit `/opt/secrets/`, run `systemd-sysusers` or `systemd-tmpfiles`, and manage `systemd` units. Service and agent accounts (`agent-bridge`, `opencode`, `openchamber`, `memu`, `perch-mcp`) hold zero `sudo` rules and run with `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ProtectHome=yes` (or `read-only` where inspecting canonical ledgers or SSH keys), `PrivateTmp=yes`, `PrivateDevices=yes`, and `RestrictNamespaces=yes`.
* **Docker Group Isolation:** Membership in the `docker` group grants root-equivalent control over the host via `/run/docker.sock` and container bind mounts. Only `<admin>` belongs to `docker`; `agent-bridge` and all AI agent processes are excluded from `docker`, preventing container-escape privilege escalation.

---

## 4. Declarative Host Provisioning

System users, groups, `/opt` directory hierarchies, POSIX modes, and collaborative ACLs are provisioned declaratively through `systemd-sysusers` and `systemd-tmpfiles` so host state is reproducible and self-healing across boots.

### 4.1 System Users & Groups (`/etc/sysusers.d/10-opt-platform.conf`)

The `sysusers.d(5)` drop-in below allocates all platform groups and locked system accounts (`u!` defaults to `/usr/sbin/nologin`) without touching regular human accounts:

```ini
# /etc/sysusers.d/10-opt-platform.conf
g bridge-ops     - -
g sshlogin       - -
g pnpm-trusted   - -

u! agent-bridge  - "Agent Bridge Orchestrator"        /opt/state/services/agent-bridge                   /usr/sbin/nologin
u! opencode      - "OpenCode Central Server"          /opt/state/services/opencode                       /usr/sbin/nologin
u! openchamber   - "OpenChamber Orchestrator"         /opt/state/services/openchamber                    /usr/sbin/nologin
u! memu          - "MemU Memory Server"               /opt/services/memu                                 /usr/sbin/nologin
u! perch-mcp     - "Semantic Perch Intelligence MCP"  /opt/state/services/semantic-perch-intelligence-mcp /usr/sbin/nologin

m <admin>        bridge-ops
m <admin>        sshlogin
m <admin>        docker
m agent-bridge   bridge-ops
```

### 4.2 Directory Trees, Ownership & POSIX ACLs (`/etc/tmpfiles.d/10-opt-platform.conf`)

Because `systemd` directory directives (`StateDirectory=`, `ConfigurationDirectory=`, `CacheDirectory=`) target `/var/lib/`, `/etc/`, and `/var/cache/`, `/etc/tmpfiles.d/10-opt-platform.conf` provisions every `/opt` and `/srv` directory with explicit modes, ownership, and `bridge-ops` default ACLs (`a+`):

```ini
# /etc/tmpfiles.d/10-opt-platform.conf
# Entrypoint & shared read-only toolchains
d /opt/bin                                         0755 root         root         - -
d /opt/tools                                       0755 root         bridge-ops   - -
d /opt/tools/uv                                    0755 root         bridge-ops   - -
d /opt/tools/volta                                 0755 root         bridge-ops   - -
d /opt/tools/bun                                   0755 root         bridge-ops   - -
d /opt/tools/rust                                  0755 root         bridge-ops   - -
d /opt/tools/go                                    0755 root         bridge-ops   - -
d /opt/tools/dotnet                                0755 root         bridge-ops   - -
d /opt/tools/gcloud                                0755 root         bridge-ops   - -
d /opt/tools/scripts                               0755 root         bridge-ops   - -

# Immutable service code & non-secret configuration
d /opt/services                                    0755 root         bridge-ops   - -
d /opt/services/1password-connect                  0755 root         bridge-ops   - -
d /opt/services/agent-bridge                       0755 root         bridge-ops   - -
d /opt/services/agent-connect                      0755 root         bridge-ops   - -
d /opt/services/memu                               0755 root         bridge-ops   - -
d /opt/services/openchamber                        0755 root         bridge-ops   - -
d /opt/services/opencode                           0755 root         bridge-ops   - -
d /opt/services/semantic-perch-intelligence-mcp    0755 root         bridge-ops   - -
# If using shared root-synced Zsh repo at /opt/config/zsh, keep 0755 root:adm (no group-write) for oh-my-zsh compaudit:
# Z /opt/config/zsh                                  0755 root         adm          - -

# Isolated secrets custody (off-limits to AI helpdesk & untrusted agents)
d /opt/secrets                                     0700 root         root         - -
d /opt/secrets/1password-connect                   0700 root         root         - -

# Durable state (services + isolated 0700 domain agent homes)
d /opt/state                                       0755 root         bridge-ops   - -
d /opt/state/services                              0755 root         bridge-ops   - -
d /opt/state/services/1password-connect            0750 root         root         - -
# Note: 1password-connect/data must stay owned by container opuser UID 999 (not root:root)
d /opt/state/services/1password-connect/data       0750 999          systemd-journal - -
d /opt/state/services/agent-bridge                 0750 agent-bridge bridge-ops   - -
d /opt/state/services/agent-connect                0750 agent-bridge bridge-ops   - -
d /opt/state/services/openchamber                  0750 openchamber  openchamber  - -
d /opt/state/services/opencode                     0750 opencode     opencode     - -
d /opt/state/services/semantic-perch-intelligence-mcp 0750 perch-mcp   perch-mcp    - -
d /opt/state/agents                                0700 agent-bridge agent-bridge - -
d /opt/state/agents/codex                          0700 agent-bridge agent-bridge - -
d /opt/state/agents/gemini                         0700 agent-bridge agent-bridge - -
d /opt/state/agents/kilo                           0700 agent-bridge agent-bridge - -
d /opt/state/agents/mistral                        0700 agent-bridge agent-bridge - -
d /opt/state/agents/qwen                           0700 agent-bridge agent-bridge - -
d /opt/state/agents/cli-auth                       0700 agent-bridge agent-bridge - -

# Disposable caches (excluded from backups)
d /opt/cache                                       0755 root         bridge-ops   - -
d /opt/cache/uv                                    0755 root         bridge-ops   - -
d /opt/cache/pnpm-store                            0755 root         bridge-ops   - -
d /opt/cache/bun                                   0755 root         bridge-ops   - -
d /opt/cache/go                                    0755 root         bridge-ops   - -
d /opt/cache/nuget                                 0755 root         bridge-ops   - -
d /opt/cache/chrome-jobs                           0755 root         bridge-ops   - -
d /opt/cache/services                              0755 root         bridge-ops   - -

# Collaborative workspaces & site-specific repositories (setgid + POSIX ACLs)
d /opt/workspaces                                  2775 root         bridge-ops   - -
a+ /opt/workspaces                                 -    -            -            - d:g:bridge-ops:rwX,g:bridge-ops:rwX
d /srv/apps                                        0755 root         bridge-ops   - -
d /srv/repos                                       2775 root         bridge-ops   - -
a+ /srv/repos                                      -    -            -            - d:g:bridge-ops:rwX,g:bridge-ops:rwX
```

---

## 5. Security & Backup Verification

All verification commands below are strictly read-only and safe for routine operational audits.

### 5.1 Read-Only Security, Provisioning & 1Password Connect Audits

Run these commands as `<admin>` (using `sudo` where inspecting `0700` roots) to verify `sysusers.d`/`tmpfiles.d` compliance, file permissions, `systemd` unit exposure, AppArmor status, and 1Password Connect loopback health:

```bash
# 1. Validate sysusers.d and tmpfiles.d syntax without mutating state
systemd-sysusers --cat-config /etc/sysusers.d/10-opt-platform.conf
systemd-tmpfiles --cat-config /etc/tmpfiles.d/10-opt-platform.conf

# 2. Verify restricted permissions on /opt/secrets and /opt/state/agents
sudo ls -ld /opt/secrets /opt/secrets/1password-connect /opt/state/agents /opt/state/agents/*
sudo stat -c '%a %U:%G %n' /opt/secrets/*.env /opt/secrets/1password-connect/1password-credentials.json

# 3. Verify collaborative setgid and POSIX ACLs on /opt/workspaces and /srv/repos
getfacl -p /opt/workspaces /srv/repos

# 4. Verify docker group membership (must exclude agent-bridge and service accounts)
getent group docker

# 5. Audit systemd unit sandboxing and AppArmor enforcement
systemd-analyze security agent-bridge.service agent-connect.service opencode-central.service openchamber.service memu.service
sudo aa-status
journalctl -k -n 50 --no-pager | grep 'apparmor="DENIED"' || true

# 6. Verify 1Password Connect service status, loopback binding, and API health
systemctl status op-connect.service --no-pager
ss -tlpn | grep -E '127\.0\.0\.1:(8080|8081)'
curl -s -o /dev/null -w "%{http_code}\n" localhost:8080/health
```

### 5.2 Backup Include & Exclude Policy

Backup snapshots separate durable configuration and state from disposable caches and isolate encrypted secret custody. The table below defines the canonical include and exclude rules for host backups.

| Scope | Backup Action | Paths | Rationale |
| :--- | :--- | :--- | :--- |
| **Platform Units & OS Config** | **Include** | `/etc/systemd/system/`, `/etc/sysusers.d/`, `/etc/tmpfiles.d/`, `/etc/apparmor.d/local/`, `/etc/environment`, `/etc/postgresql/18/` | Small, high-value host configuration with zero plaintext secrets. |
| **Durable State & DB** | **Include** | `/opt/state/`, `/var/lib/postgresql/18/main/` (or `pgBackRest` / `pg_dump`), `/opt/workspaces/`, `/srv/apps/`, `/srv/repos/`, `/home/<admin>/` | Authoritative job ledgers, `agent-connect` route state, agent session state, PostgreSQL `agent_memory` data, and source repositories. |
| **Secrets Custody** | **Include (Encrypted Separately)** | `/opt/secrets/`, `/etc/credstore.encrypted/`, `/var/lib/bridge-memory-authority/` | Holds `1password-credentials.json`, Connect tokens, and authority keys; encrypted independently from general snapshots. |
| **Disposable Caches & Artifacts** | **Exclude** | `/opt/cache/**`, `**/node_modules/`, `**/.venv/`, `**/.turbo/`, `**/.next/`, `/var/lib/opencode/worktrees/`, `/var/lib/agent-bridge/worktrees/`, `/run/` | Fully rebuildable downloads, transient PR clones, and ephemeral `tmpfs` runtime files. |
