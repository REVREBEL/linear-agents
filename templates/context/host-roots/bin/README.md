---
context:
  id: host.bin
  version: 1
  title: Shared executable entrypoints
  topics: [host, bin, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/bin/README.md -->
# /opt/bin — Shared executable entrypoints

## Owns
Root-managed executable links and direct binaries.

## Does not own
/opt/tools owns toolchain payloads; /opt/agents owns agent-local settings.

## Structure and dependencies
This host root is `/opt/bin`. Its reviewed metadata is declared as `host.bin` in `.agents/context.yaml`; this README is documentation only.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/bin` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/bin` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
