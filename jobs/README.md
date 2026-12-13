---
context:
  id: repo.jobs
  version: 1
  title: Job admission, dispatch and lifecycle
  topics: [jobs, admission, dispatch, lifecycle]
  requires: [repo.bridge]
  applies_to: ["jobs/**"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

# Job system

`admission/` validates and deduplicates deliveries. `dispatch/` contains provider-specific adapters. `preparation/` writes canonical task payloads. `lifecycle/` tracks process and progress. `persistence/` owns atomic durable ledger semantics. Previous flat `jobs/*.mjs` module paths are compatibility re-exports; use canonical imports in new code. The runtime `linear-jobs/` folder is not inside this source tree.

## Local preparation contract

Local preparation requires a non-empty direct task before memory context can be added. Its prompt retains approved, exact-scope Factory Brain and verified recovery context when optional signed M14 recall is unavailable; successful recall is lower-trust reference only. Task filenames include a full SHA-256 digest of the canonical agent/delivery key so sanitized delivery IDs cannot overwrite one another. See the [preparation owner README](preparation/README.md) for prompt ordering, scope checks, ledger-path handling and regression coverage.

## ABR-17 submission effects

`persistence/submission-outbox.mjs` provides the transactional effect journal under the canonical job-state directory. Admission remains owned by the existing job-store, never the journal.
