---
context:
  id: host.secrets
  version: 1
  title: Protected credentials directory
  topics: [host, secrets, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/secrets/README.md -->
# /opt/secrets — Protected credentials directory

## Owns
Root-only per-service secret material and Connect configuration.

## Does not own
/opt/config owns non-secret templates; /opt/services owns executables.

## Structure and dependencies
This host root is `/opt/secrets`. Its reviewed metadata is declared as `host.secrets` in `.agents/context.yaml`; this README is documentation only.

- `notebooklm-mcp.env` — optional root-owned mode-`0600` systemd environment file for service-only tokens or secrets. Keep secrets out of unit `Environment=` directives and shell profiles.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/secrets` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/secrets` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
