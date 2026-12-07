---
context:
  id: host.tools
  version: 1
  title: Read-only shared toolchains
  topics: [host, tools, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/tools/README.md -->
# /opt/tools — Read-only shared toolchains

## Owns
Versioned uv, Volta, Bun, Python, Rust, Go, and .NET distribution trees.

## Does not own
/opt/bin owns executable entrypoints; /opt/cache owns disposable caches.

## Structure and dependencies
This host root is `/opt/tools`. Its reviewed metadata is declared as `host.tools` in `.agents/context.yaml`; this README is documentation only.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/tools` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/tools` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
