---
context:
  id: "host.service-example"
  version: 1
  title: "Service runtime ownership"
  topics: [service, host, runtime]
  requires: []
  applies_to: ["**/*"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

# Service — scoped responsibilities

## Owns
Document the executable service and its owned filesystem paths.

## Does not own
Identify separately owned secrets, mutable state, caches and neighboring services.

## Structure and dependencies
Document service dependencies and nonsecret path references.

## Runtime contract
Describe dedicated service identity, systemd security policy and deployment boundaries.

## Verification
Provide read-only checks for healthy installation without revealing secrets.

## Update policy
Keep this reviewed source synchronized with service changes.
