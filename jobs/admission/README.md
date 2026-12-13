# Job admission

`job-admission.mjs`, `job-preflight.mjs`, `unrouted-delivery.mjs` implement delivery identity, preflight and safe duplicate/recovery rules. Admission coordination lives at `../../bridge/orchestration/job-admission-coordinator.mjs` and must precede side effects.

## ABR-17 M4 — Managed delivery admission

Managed coding admission requires an approved local route and skips workspace Linear credential synchronization. The canonical claim records managed mode, and duplicate delivery is not acknowledged as accepted until a durable managed launch marker exists. Invalid managed routes never fall through to legacy remote dispatch.


## Mock Agent OAuth and completion boundary

Mock Agent is a Worker-owned integration, not a local CLI provider. The `linear-mock-agent` Worker owns its Linear OAuth installation and performs Linear API activity. Admission therefore skips `syncLinearCredential` for `mock` jobs and never writes `MOCK_LINEAR_API_KEY` or `.env.linear-bridge` into a repository workspace. Before the durable delivery claim, preflight validates the completion callback against the exact HTTPS endpoint `https://linear-mock.revrebel.io/complete` with no credentials, query, or fragment.
