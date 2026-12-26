# Ingress handler owners

Canonical modules: `diagnostic-routes.mjs`, `review-routes.mjs`, `github-webhook-routes.mjs`, `trae-callback-routes.mjs`, `issue-completion-route.mjs`. Every handler keeps its existing authentication and callback contract. Compose them through `../server/http-route-composition.mjs`, never create an additional server or duplicate dispatch state.

## ABR-17 M2 — Private submission channel

`submission-channel.mjs` handles one bounded newline-delimited issue/summary request on a duplex channel already bound by the trusted launcher, for example inherited FD 3. It does not listen publicly, accept caller-supplied identity/token, or add a route to the existing HTTP server. See [submission contract](../../docs/ABR17_SUBMISSION_COORDINATOR.md).

M4 permits a bounded private submission channel lifetime of up to one hour to match the authorized native launch. This is still one framed request, not public ingress. The supervisor must keep the descriptor private and terminate the process tree at expiry.

## M13 advisory issue completion hint

The existing authenticated `/issue-completed` cleanup sends only `{issueId}` to the **optional** protected memory client before local task-file cleanup (Mac remote cleanup unchanged), if configured. The shared-secret webhook, provider exit, local job JSON and body are *not proof* of PR merge, review, CI, Linear status or source provenance. The root operator coordinator must re-verify all evidence and reject unpinned jobs, stale approvals and incomplete commits. A missing/failed memory client never blocks the original cleanup response. No new HTTP route.

## M14 — preserve admission evidence until verified promotion

The existing authenticated `/issue-completed` route now asks the opt-in
protected root memory host for a **durably accepted hint before deleting**
the original task inbox. An `{status:"accepted",jobKey}` response identifies
the exact operator-pinned job with a durably accepted root intent; it **does
not mean** GitHub review, CI, Linear completion or native persistence passed.
Only that job's original task remains for the root worker's independent
verification; the HTTP response includes `memoryVerificationPending: true`.

An explicit `{status:"denied"}` permits ordinary cleanup of unmarked tasks.
An `{status:"uncertain"}` (including a timeout or lost response after possible
enqueue) conservatively retains authenticated issue task evidence until root
operator reconciliation. Previously marked tasks remain retained across
repeated callbacks or feature disablement. Neither an absent client nor an
uncertain response grants privileged authorization. The operator separately
clears retained tasks only after approved receipts and backup/rollback checks.


### Durable retention across repeated completion callbacks

The handler writes `memoryVerificationPending: true` into the exact
issue-matched canonical job ledger before it returns accepted retention.
Subsequent callbacks honor that durable marker even if the protected operator
refuses a duplicate, is offline, times out, or the optional feature is
temporarily disabled. A failure to persist the marker fails the request
before any task deletion. Replaying callbacks **never** automatically repeats
a native commit.

Local jobs already marked `inboxClearedAt` are skipped on replay before any
filesystem unlink or ledger transition. This preserves idempotence even when
an earlier cleared inbox directory is no longer writable by `agent-bridge`.
 Only the operator may explicitly clear that retention marker
after independent receipt/reconciliation and final cleanup approval.


### M14 exact pinned-job acknowledgments and uncertain-response retention

The root server returns the exact manifest-pinned job key alongside a durable
accepted completion acknowledgment. A duplicate for the same fsynced intent
returns the same pinned key without re-enqueueing a native write. A changed
manifest digest is denied.

The Bridge durably marks `memoryVerificationPending: true` for only the
matched pinned local job when the root response is confirmed. If the
transport times out or loses its reply after a possible enqueue, the result
is explicitly `uncertain`: the Bridge retains all local task evidence for
that authenticated issue pending operator reconciliation. A definitive
root denial cleans only records without earlier durable retention. Earlier
marks survive outages, restarts and repeated completion callbacks. Neither
a retention mark nor a webhook proves that native memory was approved.


## ABR-18 Phase 1 — optional GitHub EventIntelligence shadow receipts

The existing authenticated `/github/events` route may additionally write
metadata-only classified receipts when the operator explicitly sets
`EVENT_INTELLIGENCE_MODE=shadow`. The original `recordGithubEvent`, review
claim, dispatch/recovery, and HTTP responses remain authoritative and
unchanged. A shadow `dispatch` classification is **advisory only**, never
a second handoff. Failed shadow storage emits a redacted error code and
does not claim new review progress. No new public endpoint, model call,
Worker deployment, or production activation occurs in this phase.


## ABR-18 Phase 2A — private durable Linear intake

`event-intelligence-intake-route.mjs` accepts authenticated, already
HMAC-verified/OAuth-verified metadata from the ChatGPT reviewer Worker
on `POST /event-intelligence/intake`, only in explicit
`EVENT_INTELLIGENCE_MODE=shadow`. Bearer and known reviewer identity
are mandatory, and malformed/unlinked scope records are rejected.
This is not a public Linear webhook, not a general agent route and
not a reviewer authorization. Normal `/jobs` routing remains separate.

`persistNoPromptIntake` writes 0600 records under
`linear-jobs/event-intelligence/linear-intake` using atomic exclusive
creation, file fsync and directory fsync before the 202 ACK.
Deduplication binds workspace and the SHA-256 of the signed Linear body;
a conflicting same-key payload fails instead of being silently
overwritten. Receipts store verified Linear issue facts, unverified
candidate repository/PR number, provider-enrichment state and
explicitly `dispatched:false`. No OAuth token, user prompt, raw webhook
body or GitHub review text is persisted.


The `EVENT_INTELLIGENCE_INTAKE_TOKEN` on the Bridge is distinct from
`BRIDGE_SHARED_SECRET` used by coding agents and must be provisioned
only to the ChatGPT reviewer Worker. Missing or undersized tokens
fail closed, and a generic `/jobs` bearer cannot authorize this route.

## ABR-135 — authenticated human reviewer admission

With `CHATGPT_REVIEW_MEMORY_ENABLED=true`, review inbox bearer authentication
is necessary but not sufficient. For a specific pending review, POST
`/reviews/challenge` with its review ID and original Linear issue UUID. The
configured human ChatGPT account posts the exact returned statement on that
issue, then POSTs `/reviews/claim` with review ID, issue UUID and comment UUID.
The Bridge independently checks author, one-time statement, expiry, project,
tenant, a unique provider-resolved original issue, exact attached PR and current GitHub head. Caller-supplied actor and
scope fields are ignored. A claimed review is durable before optional signed
recall; the response includes only a lower-trust reference or null. A
completion must name the matching proof comment and independently verified
fresh outcome-specific Linear comment from that same human, obtained through
`/reviews/completion-challenge`. A reviewed outcome also requires a published
current-head GitHub review submitted after admission. A response-loss retry
requires the identical claim proof before its original expiry; recall
outages log a sanitized warning without discarding the durable claim. The legacy feature-off route does
not acquire memory authority. No coding agent or browser is launched.

Mock issue-completion cleanup applies the same accepted, uncertain, and durable memory-retention policy as coding-agent inboxes, after validating the exact protected runtime envelope path. Ordinary unpinned Mock completion still removes its own envelope and closes the ledger record. A source pin must be active before issue completion triggers verified promotion; a replay or lost root response must not remove retained evidence.
