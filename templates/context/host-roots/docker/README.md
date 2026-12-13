---
context:
  id: host.docker
  version: 1
  title: Legacy Docker installation paths
  topics: [host, docker, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/docker/README.md -->
# /opt/config/docker-reference — Legacy Docker installation paths

## Owns
Historical Docker-managed resources pending reconciliation.

## Does not own
Portainer owns container lifecycles; /opt/services owns migrated service code.

## Structure and dependencies
This host root is `/opt/config/docker-reference`. Its reviewed metadata is declared as `host.docker` in `.agents/context.yaml`; this README is documentation only.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/config/docker-reference` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/config/docker-reference` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
