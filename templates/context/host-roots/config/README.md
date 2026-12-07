---
context:
  id: host.config
  version: 1
  title: Host shared configuration
  topics: [host, config, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/config/README.md -->
# /opt/config — Host shared configuration

## Owns
Non-secret configuration and reviewed context templates.

## Does not own
/opt/secrets owns credentials; Git owns reviewed source.

## Structure and dependencies
This host root is `/opt/config`. Its reviewed metadata is declared as `host.config` in `.agents/context.yaml`; this README is documentation only.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/config` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/config` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
