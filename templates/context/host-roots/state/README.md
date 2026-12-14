---
context:
  id: host.state
  version: 1
  title: Persistent operational state
  topics: [host, state, operations]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

<!-- Managed source: templates/context/host-roots/state/README.md -->
# /opt/state — Persistent operational state

## Owns
Persistent service and runtime state outside immutable code.

## Does not own
/opt/services owns service binaries; /opt/cache owns disposable cache.

## Structure and dependencies
This host root is `/opt/state`. Its reviewed metadata is declared as `host.state` in `.agents/context.yaml`; this README is documentation only.

- `services/notebooklm-mcp/` — persistent NotebookLM profile and authentication state under `.notebooklm/profiles/default/`, owned by the dedicated `notebooklm-mcp` service identity.

## Runtime contract
Permissions and execution authority are defined by the service and operator policies, not by this README. Do not infer that a command, service, or integration is enabled merely because its directory exists.

## Verification
Inspect path and permissions with `stat -c "%a %U:%G %n" /opt/state` when the directory exists; inspect expected root aliases with `python3 scripts/validate-context-contract.py` from the reviewed checkout.

## Update policy
Update this Git source when the `/opt/state` ownership or operational contract changes; deploy only through the reviewed host README reconciler.
