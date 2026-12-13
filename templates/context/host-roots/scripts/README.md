---
context:
  id: host.scripts
  version: 1
  title: Host maintenance scripts
  topics: [host, scripts, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/scripts/README.md -->
# /opt/tools/scripts — Host maintenance scripts

## Owns
Operator-maintained scripts for host maintenance.

## Does not own
Reviewed application scripts remain in Git; services live under /opt/services.

## Structure and dependencies
This host root is `/opt/tools/scripts`. Its reviewed metadata is declared as `host.scripts` in `.agents/context.yaml`; this README is documentation only.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/tools/scripts` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/tools/scripts` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
