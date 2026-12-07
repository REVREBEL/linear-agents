---
context:
  id: host.backup
  version: 1
  title: Migration backup staging
  topics: [host, backup, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/backup/README.md -->
# /opt/backup — Migration backup staging

## Owns
Operator-managed local backup artifacts and migration checkpoints.

## Does not own
Production credentials belong in /opt/secrets; database files remain in native locations.

## Structure and dependencies
This host root is `/opt/backup`. Its reviewed metadata is declared as `host.backup` in `.agents/context.yaml`; this README is documentation only.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/backup` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/backup` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
