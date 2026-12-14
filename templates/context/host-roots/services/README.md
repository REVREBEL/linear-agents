---
context:
  id: host.services
  version: 1
  title: Service installation roots
  topics: [host, services, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/services/README.md -->
# /opt/services — Service installation roots

## Owns
Installed application code and service-specific configs.

## Does not own
/opt/state owns mutable service state; /opt/secrets owns credentials.

## Structure and dependencies
This host root is `/opt/services`. Its reviewed metadata is declared as `host.services` in `.agents/context.yaml`; this README is documentation only.

- `notebooklm-mcp/` — isolated `notebooklm-py` 0.8.7 environment and `notebooklm-mcp.service`; Streamable HTTP binds only to `127.0.0.1:9420/mcp` under the dedicated `notebooklm-mcp` service identity. It is not exposed through Cloudflare or the Linear `/jobs` listener.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/services` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/services` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
