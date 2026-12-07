---
context:
  id: host.cache
  version: 1
  title: Shared disposable caches
  topics: [host, cache, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/cache/README.md -->
# /opt/cache — Shared disposable caches

## Owns
Tooling download/build caches and package stores.

## Does not own
/opt/state owns durable state; /opt/secrets owns protected credentials.

## Structure and dependencies
This host root is `/opt/cache`. Its reviewed metadata is declared as `host.cache` in `.agents/context.yaml`; this README is documentation only.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/cache` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/cache` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
