---
context:
  id: host.workspaces
  version: 1
  title: Project checkout workspaces
  topics: [host, workspaces, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/workspaces/README.md -->
# /opt/workspaces — Project checkout workspaces

## Owns
Git worktrees and project checkout directories.

## Does not own
/opt/state owns persistent service ledgers; /var/lib/agent-bridge/worktrees owns bounded service worktrees.

## Structure and dependencies
This host root is `/opt/workspaces`. Its reviewed metadata is declared as `host.workspaces` in `.agents/context.yaml`; this README is documentation only.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/workspaces` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/workspaces` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
