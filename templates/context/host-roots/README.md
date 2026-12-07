# Reviewed Ubuntu host-root context READMEs

**Source of truth:** these 14 Git-reviewed documents, not private runtime directories. Each file has a stable `context.id` that matches the optional host-root aliases declared by `.agents/context.yaml`.

| Git source | Installed target | Context ID |
| --- | --- | --- |
| `agents/README.md` | `/opt/agents/README.md` | `host.agent-runtimes` |
| `agent-tools/README.md` | `/opt/agent-tools/README.md` | `host.agent-tools` |
| `global-tools/README.md` | `/opt/global-tools/README.md` | `host.global-tools` |
| `bin/README.md` | `/opt/bin/README.md` | `host.bin` |
| `tools/README.md` | `/opt/tools/README.md` | `host.tools` |
| `services/README.md` | `/opt/services/README.md` | `host.services` |
| `config/README.md` | `/opt/config/README.md` | `host.config` |
| `state/README.md` | `/opt/state/README.md` | `host.state` |
| `workspaces/README.md` | `/opt/workspaces/README.md` | `host.workspaces` |
| `cache/README.md` | `/opt/cache/README.md` | `host.cache` |
| `secrets/README.md` | `/opt/secrets/README.md` | `host.secrets` |
| `docker/README.md` | `/opt/docker/README.md` | `host.docker` |
| `backup/README.md` | `/opt/backup/README.md` | `host.backup` |
| `scripts/README.md` | `/opt/scripts/README.md` | `host.scripts` |


## Reconciliation

From a reviewed Agent Bridge Git checkout on the target Ubuntu host:

- `python3 scripts/reconcile-host-root-readmes.py --validate` verifies all source documents against the frontmatter schema and manifest aliases without touching the host.
- `python3 scripts/reconcile-host-root-readmes.py --check` compares those sources with installed documents, reporting missing or drifted READMEs.
- `python3 scripts/reconcile-host-root-readmes.py --apply` explicitly installs the reviewed three documents with existing host-directory write permissions, retaining backups when managed files change.

The installer requires each targeted `/opt` directory to exist (including the optional legacy Docker root); does not create or change runtime homes; refuses symlinks and unowned READMEs; and changes **only** the three named README files. An initial check is expected to report missing files until the reviewed source has been applied after merge.

These documents contain ownership, discovery, dependencies and read-only verification instructions; no secrets, account state or private conversations. They do not enable a context resolver, Linear agent, Worker, adapter, shell launcher or service.

The general context template remains `templates/context/host-root.README.template.md`. Milestone B6 separately owns installation of shared reusable templates into `/opt/agent-tools/templates/context/`.
