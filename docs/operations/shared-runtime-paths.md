# Shared runtime and agent profile paths

December 2026 migration target (ABR-119 and related deployment tickets):

| Purpose | Canonical path |
|---|---|
| Tool entrypoints | `/opt/bin` |
| Volta and Node toolchains | `/opt/tools/volta` |
| Agent Bridge immutable release | `/opt/services/agent-bridge` |
| Agent Connect immutable release | `/opt/services/agent-connect` |
| MemU CLI | `/opt/services/memu/.venv/bin/memu` |
| Agent Bridge durable state | `/opt/state/services/agent-bridge` |
| Agent Connect durable state | `/opt/state/services/agent-connect` |
| Non-secret reference templates | `/opt/config/<service>/` |
| Protected Connect bootstrap environment | `/opt/secrets/<service>.env` |
| Managed worktrees | `/var/lib/agent-bridge/worktrees` |

Use `/opt/bin` on PATH and keep immutable releases separate from writable
state. The scoped Connect bootstrap files are root-owned mode 0600; resolve
references with `op run` within the approved service or operator boundary.
Privileged memory authority requires independently verified immutable
executables and trusted ancestors; shared tool paths are not proof of trust.
PostgreSQL 18 remains in its native installation on port 5433.

Legacy home and checkout symlinks are migration inputs, not the canonical
deployment. Preserve rollback state until the deployment acceptance passes.
