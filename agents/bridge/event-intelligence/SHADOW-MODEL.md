# ABR-18 M1: model-assisted shadow triage

Source: the EventIntelligence v2 research blueprint and the existing metadata-only
ABR-18 authenticated shadow intake. This implementation **does not** activate
or change GitHub/Linear dispatch, admission, or reviewer authority.

The existing Bridge webhook writes immutable metadata to
`$JOBS_DIR/event-intelligence/shadow` only when
`EVENT_INTELLIGENCE_MODE=shadow`. A **separate operator-owned, offline**
runner reads those private receipts and writes independent decisions to
`$JOBS_DIR/event-intelligence/model-decisions`.

The classifier is pinned to OpenRouter's
`google/gemma-4-26b-a4b-it:free` as specified in the blueprint. The model
receives only the bounded normalized shadow metadata: no raw webhook text,
credentials, PR diffs, user prompt context, or publication authority.
It returns a validated advisory JSON decision. It cannot launch agents or
override deterministic policy. Errors are saved as `inference_unavailable`
with no secrets or error bodies. Durable no-clobber receipts persist across
restarts, and original decision/delivery hashes are checked on re-read.

## Operator-only activation (not a production deployment)

The host must independently provision a *dedicated scoped* secret
`OPENROUTER_API_KEY` and a private `JOBS_DIR`.
Only when the host deliberately sets `EVENT_INTELLIGENCE_MODE=shadow`
may the standalone runner execute:

`npm run event-intelligence:shadow:run`

Use `npm run event-intelligence:shadow:test` for deterministic local tests.
No live credential is included in this repository or in the test harness.

The optional Parallel Decisions fast-path, verified GitHub enrichments,
inbox handoff, and OpenCode reverse routing remain subsequent milestones.
This initial runner does not claim any of those are connected. Comparing
decisions against historical fixtures requires running the shadow batch
with authorized, previously captured event receipts.

Production execution requires operator-supplied service environment and
scheduled invocation; **no service or secret is automatically changed**.

## M1 review hardening

A shadow receipt is published through a fully synced temporary inode and
atomic hard-link rather than exposing a partially written destination.
The evaluator recomputes event/delivery/payload hashes, projects an explicit
metadata allowlist, reads OpenRouter responses with a bounded stream, and
isolates invalid receipts in a private quarantine. It evaluates signed Linear
intake metadata as well as GitHub shadow receipts, with no PR-link authority.

Source receipts are retained in an archive after a terminal result and
removed from the active scan set. The input scan examines a bounded number
of entries per source per batch. A transient inference failure appends an
immutable attempt record and is eligible for the next run, up to three
attempts; permanent errors and exhausted retries finalize an unavailable,
non-dispatching decision. Model receipts carry a full-record integrity digest.
No automatic source, GitHub, Linear, or review dispatch mutations occur.
A crashed exclusive claim requires explicit operator reconciliation.

Repository-wide PR submission/update follow-ups are codified in
`AGENTS.md`, with 3- and 5-minute unresolved-thread checks in
`.github/workflows/pr-review-followup.yml`.

## Historical replay acceptance (M1)

Use `npm run event-intelligence:history:replay` with explicit
`EVENT_INTELLIGENCE_HISTORICAL_JOURNAL` and
`EVENT_INTELLIGENCE_REPLAY_ROOT` on a trusted service account. The output
must be outside the source journal's parent directory. It converts only
previously persisted Bridge-authenticated metadata (no comment bodies),
and assumes missing PR authorship is unknown. The replay is offline and
never creates an agent handoff.

`npm run event-intelligence:history:test` runs bounded replay and
replay-metrics fixtures. Decision agreement counts describe differences
between the deterministic fallback and a separately executed model,
**not** accuracy against independently labeled review outcomes.

## Provider rate-limit acceptance (M1)

The real OpenRouter shadow probe returned HTTP 429 for the configured
`google/gemma-4-26b-a4b-it:free` candidate. This is a provider rate-limit
signal, not a successful model decision. A bounded operator invocation uses
`OPENROUTER_API_KEY` sourced from the approved scoped provider environment (operator-managed `op://` references resolved with `op run`), and
`EVENT_INTELLIGENCE_SHADOW_LIMIT` defaults to **1** inference per run.
When OpenRouter responds with HTTP 429, the batch records one immutable,
retryable attempt and stops rather than consuming retries across the backlog.
No alternate paid model, agent dispatch or production deployment is enabled.

## Independent decision-quality acceptance (M2)

Run `npm run event-intelligence:quality:report` in isolated shadow mode with
`EVENT_INTELLIGENCE_REPLAY_ROOT` pointing to the private, existing replay
directory. Optionally set `EVENT_INTELLIGENCE_VERIFIED_LABEL_FILE` to a
*separately adjudicated*, owner-only (0600) JSONL file **outside Git**.
Each line must have this shape (values are illustrative, **not** real labels):

```json
{"deliveryHash":"<64-character delivery digest>","sourceHash":"<64-character receipt digest>","expectedDecision":"dispatch","expectedIntent":"initial_pr_review","labelSource":"human_verified","evidenceRef":"github:owner/repository#123","reviewedAt":"2026-12-05T00:00:00Z"}
```

The label is valid only after a person independently checks the original
event against supporting PR/issue/review evidence and records the matching
source hash. Neither historical fallback decisions nor model outputs may
be copied into the label file and called ground truth. Historical journals
without verified authorship **must not** be used to infer PR authorship.

The read-only evaluator validates owner-only files, receipt integrity,
source binding and duplicate labels. It calculates decision/intent accuracy,
missed actionable events, false actionable escalations, and unavailable
inferences. It does not write events, trigger inference, or dispatch agents.
Rates have `null` denominators when unsupported by the evidence. With zero
independent labels or zero classified model receipts, the scorecard reports
`qualityStatus: "not_evaluated"`, **not** a passing score. A `partial` score
signals uncovered labels, unavailable inference, or invalid receipts.

The candidate free Gemma model still returned HTTP 429 on the second live
operator-controlled attempt. The latest isolated host report has no
successful model decisions and no verified labels; quality acceptance is
therefore pending, not passed. No automatic paid-model fallback or
unverified historical labeling is authorized.
