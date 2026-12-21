---
context:
  id: repo.integrations
  version: 1
  title: External event and provider integration adapters
  topics: [integrations, github, linear, providers, review]
  requires: [repo.bridge, repo.agents]
  applies_to: ["integrations/**"]
  update_on: [behavior, contracts, configuration, dependencies, security, deployment]
---

# Integrations — external API and provider adapter ownership

This directory owns **source-controlled adapters and normalization utilities** used by the Bridge. It does not own webhook admission, runtime job scheduling, authoritative project routing, native agent identities, or provider account credentials.

## Modules

| Source | Responsibility |
| --- | --- |
| `github-events.mjs` | Sanitize and classify GitHub PR/comment events, keep a metadata-only event journal and derive review routing/alerts |
| `event-intelligence.mjs` | ABR-18 Phase 1 trusted GitHub/Linear event normalization, deterministic shadow classification, versioned semantic-work identity, and metadata-only deduplicated shadow journal; no model call, public ingress or new review dispatch |
| `event-intelligence-enrichment.mjs` | ABR-18 Phase 2B1 restricted, operator-pinned GitHub review metadata enrichment and independent review-handoff/review-publication status reconciliation; no dispatch |
| `linear-credentials.mjs` | Fetch agent-specific Linear app credentials through the pinned Worker flow and write local ignored `.env.linear-bridge` with restricted permissions |
| `review-linear-notifier.mjs` | Create/update deterministically identified Linear **review** issues; distinguishes the ChatGPT review harness from ChatGPT CLI coding assignments |
| [`litellm/`](litellm/README.md) | Loopback LiteLLM OpenAI-compatible Chat Completions adapter and bounded tool execution |
| [`openrouter/`](openrouter/README.md) | OpenRouter Agent SDK adapter with explicit provider/model binding and bounded steps |

## Boundaries

`bridge/server/` and `bridge/handlers/` own authenticated ingress and orchestration; `jobs/` owns job persistence/lifecycle; `agents/registry.json` owns declarative Bridge agent identities. The `linear-agent-bridge/` compatibility exports for several modules are not separate authoritative implementations.

GitHub review comment bodies and PR diffs are **untrusted evidence**; they are not executable agent instructions. Linear credential tokens and private routing data belong in protected host state, not commits or documentation. A model SDK or installed provider adapter does not create an agent identity or grant permission to dispatch.

## Verification

Read the relevant module and its calling Bridge handlers, then run focused existing regression tests for the affected adapter. Provider-specific test entrypoints and environment requirements are documented in the nested READMEs.

## Update policy

Update this README and the nearest provider README with any changes to event classification, credential handling, review notifications, provider runtime requirements, tool authorization, or dispatch callback contracts. Do not move Bridge admission/security rules into this directory.

## ABR-17 M2 — Host-only GitHub App broker

`submission-github-broker.mjs` requires explicit agent/repository/app/installation/numeric repository ID mapping and operator-owned private-key loader. It verifies signed app identity and repository installation, requests one-repository read-only token permissions, validates response scope and expiry, and returns only read-only GitHub operations, not credentials. It never falls back to the first installation. Real installation verification and M3 publication permissions are not enabled by the fixture. See [submission contract](../docs/ABR17_SUBMISSION_COORDINATOR.md).

## ABR-17 M3 — Host-only provider clients

`submission-github-broker.mjs` remains read-only by default; explicit M3 publication enables repository-scoped pull_requests:write only (no contents write), scoped PR list/create/read and validated exact head/base. `submission-linear-worker.mjs` uses fixed Linear GraphQL and mapped HTTPS Worker /complete, checks viewer/organization/team/issue and authorized state, verifies comments by operation marker and author, verifies session ownership before completion and reads paginated activities and latest terminal state afterwards. No raw credentials or responses leave these trusted adapters. See [M3 contract](../docs/ABR17_SUBMISSION_COORDINATOR.md).

M5 offline recovery uses `allowObservation:true` without `allowPublication` in the GitHub App broker. The read-only facade permits exact PR list/read observation and cannot create PRs. Worker secret loading is denied in offline recovery composition.


## ABR-18 Phase 1 — EventIntelligence shadow-only observation

`event-intelligence.mjs` consumes **already authenticated** GitHub route events
or verified Linear installation metadata. It does not verify signatures,
resolve OAuth installations, authorize reviewer identities, or act on untrusted
PR text. A missing `promptContext` does **not** imply a linked Linear
notification is irrelevant: the deterministic prefilter records such
notifications as `defer` pending issue/PR enrichment.

Only `EVENT_INTELLIGENCE_MODE=shadow` opts the existing authenticated
GitHub ingress into a second metadata-only receipt under the existing
`linear-jobs/event-intelligence/shadow` state root. Each delivery is
atomically claimed by a namespaced SHA-256 key, independently of the
semantic review key (installation/organization, repository, PR, head SHA,
review cycle and finding fingerprint). No raw PR body, diff, prompt,
credential, model payload or secret is stored. Existing GitHub review
admission, deduplication, handoff, response and Linear routing are unchanged.
Shadow failures are logged with a bounded code without altering the live
handoff. PR author is taken from the signed `pull_request.user.login` (or `issue.user.login` for review comments) and is distinct from `sender.login` / the comment author. Routine Renovate PR filtering uses the trusted PR creator, not whichever actor delivered a synchronize event. Substantive comments are never discarded solely because of the PR creator. Missing verified PR authorship defers initial review; self-authored loop suppression still checks the **event actor**. `off` and `enforced` do **not** activate new dispatch in Phase 1.

Phase 2 must connect signed no-prompt Linear Worker notifications to a
durable, verifiable Bridge intake and enrich GitHub check/review state.
The reference-only TypeScript prototype in `agents/bridge/event-intelligence/`
is **not** a runnable production dispatcher. Semantic model inference,
approval, launch acknowledgment and enforcement require separately reviewed
work; a shadow `dispatch` recommendation never launches an agent.


## ABR-18 Phase 2A — intake and trusted context provenance

`event-intelligence-intake.mjs` validates the Worker-to-Bridge
no-prompt notification contract. The HMAC verification and OAuth
verification are performed in the signed incoming reviewer Worker,
where the Linear installation token resides. The Bridge still checks
its private shared bearer and literal reviewer identity; it does
not trust anonymous claims of signature verification.

The initial enrichment is **Linear-only**: current issue organization,
identifier, state and project are fetched with the installed app token.
The GitHub PR link extracted from the signed notification is **not**
verification of head SHA, CI state, review threads or permissions.
Unverified candidates remain `awaiting_verified_github_evidence`.
Unlinked records remain `awaiting_issue_link`. No classification
result can authorize review dispatch, and `/jobs` remains untouched.
A separate reviewed GitHub App evidence-gate and actual launch
acknowledgment are required before Phase 2 can make review dispatch
decisions.


Production activation needs a reviewer-only, 32+ character secret
`EVENT_INTELLIGENCE_INTAKE_TOKEN` configured consistently in the
ChatGPT reviewer Cloudflare Worker and protected Bridge environment.
Do not reuse generic `BRIDGE_SHARED_SECRET`. Keep shadow mode disabled
until both ends have the secret and operator acceptance is complete.

### ABR-18 PR #291 review hardening — crash-safe signed delivery receipts

The private `linear-intake` receipt is published only **after** a complete
temporary inode has been written and fsynced. An exclusive same-directory
hard-link to its final JSON name makes publication atomic without
overwriting an existing receipt; the directory is fsynced before 202.
An interrupted write cannot leave a partial final JSON, and a competing
delivery or retry can never replace an existing receipt.

Deduplication compares a stable signed-event fingerprint (provider,
organization, delivery ID/body SHA, worker identity, issue/session identity
and signed PR candidate). OAuth-fetched issue state, project and other
mutable enrichment facts are retained as the **first accepted snapshot**
but excluded from that fingerprint. Thus a lost ACK can be retried safely
even after a Linear state or project change, while mismatched signed
event fields are still refused. Incomplete writes, link failures,
lost-ACK recovery, concurrent duplicates and changed provider facts
have focused regressions.


## ABR-18 Phase 2B1 — independently verified GitHub review context

`submission-github-broker.mjs` supports a distinct reviewer-only
`forReviewScope` facade when its protected host-only
`allowObservation:true` boundary is enabled without publication.
The caller must supply an operator-pinned mapping for agent identity
`chatgpt-review`, exact repository, App ID, and installation ID. The
broker verifies GitHub App JWT, installation, numeric repository ID,
single-repository token scope, and read-only permissions. It never
returns private keys, access tokens or arbitrary fetch methods.

`observeReview(number, requiredChecks)` obtains fresh GitHub PR
head/base SHA, state/draft, required CI runs identified by exact
check name AND GitHub App ID, submitted reviews on that head, and
unresolved threads via bounded GitHub GraphQL. It rejects foreign
forks, invalid SHA/refs, missing/ambiguous required checks as ready,
pagination, stale heads mid-request, and provider errors.
`githubContextReady` represents GitHub evidence only, never dispatch
authorization; `dispatchAuthorized:false` and
`reviewLaunchStatus:not_started` remain explicit. Current-head
`CHANGES_REQUESTED` reviews block readiness.

`event-intelligence-enrichment.mjs` consumes an existing private,
fsynced Phase 2A intake receipt and operator-owned organization/repo
scope. The notification PR is only a candidate. Even with GitHub CI
and reviews clean, evaluation defers until exact Linear issue-to-PR
association and reviewer routing are independently verified.
It cannot mutate intake, start jobs or publish GitHub reviews.

`reconcileReviewProgress` distinguishes pending, claimed, attempted
but unverified Shortcuts/SSH handoffs, uncertain handoffs and blocked
work. It accepts a published review only after an injected existing
trusted GitHub reviewer verifier freshly validates review ID, actor
and head SHA. No `HANDOFF_ATTEMPTED` means actual launch. True
ChatGPT launch/start proof needs separately approved runtime integration.

This is non-wired source: no production Bridge/Worker deployment,
permissions, credentials or dispatch mode are changed. The next
integration milestone connects root-approved reviewer GitHub App
key loading, durable intake scanning, and verified Linear issue-to-PR
linkage before any live shadow scoring.

### ABR-18 model-assisted event triage

`event-intelligence-model.mjs` implements an isolated, pinned
`google/gemma-4-26b-a4b-it:free` OpenRouter client with schema validation
and an offline evaluator for the pre-existing authenticated shadow receipts.
Model outputs are persisted separately as immutable, advisory records with
no-clobber publication and source-hash collision checks. Invalid model
outputs or unavailable inference fail closed; no model result grants GitHub,
Linear, or agent-dispatch authorization.

ABR-18 shadow evaluation now verifies self-consistent source hashes before
classification, restricts outbound metadata with a second allowlist at the
client boundary, and reads provider response streams with a hard byte cap.
The offline batch handles both authenticated GitHub shadow and signed Linear
intake receipts; it archives successful sources, quarantines invalid inputs,
retains append-only error attempts with a bounded cross-run retry count, and
prevents concurrent inference on the same receipt using exclusive claims.
All classifications remain non-authoritative.

### ABR-18 M1 historical replay and decision-quality sampling

`event-intelligence-replay.mjs` takes the existing Bridge-authenticated
metadata journal, reconstructs only whitelisted normalized GitHub fields,
and writes deterministic shadow receipts to a separately configured,
private evaluation directory. Historical PR authorship is **unknown**, not
inferred from the webhook actor; historical delivery metadata is not
fresh GitHub verification or permission to review. It also reads the
separate model-decision directory to report agreement counts without
exposing event payloads. Empty model decisions mean that no real inference
quality has been measured.

For ABR-18 OpenRouter shadow inference, HTTP 429 is distinguished from
generic transient failures. A rate-limited batch stops after its first
durable attempt, preserving the rest of the active queue for subsequent
operator-controlled runs.

## ABR-18 M2 — Independent model decision-quality acceptance

`event-intelligence-quality.mjs` is a read-only, offline evaluation adapter
for already-persisted advisory shadow decisions. It never calls the model,
modifies Bridge events, or dispatches agents. Independent human-reviewed labels
must carry the exact delivery/source digest binding, adjudicated decision and
intent, evidence reference and review date. The evaluator checks owner-only
files and immutable receipt integrity, and explicitly reports `not_evaluated`
with null accuracy when the sample has no successful independently labeled
model outputs. Stale labels, duplicate labels and tampered receipts cannot
silently count as classification accuracy. See
[ABR-18 shadow acceptance](../agents/bridge/event-intelligence/SHADOW-MODEL.md).

## ABR-135 — inbox-only review routing

The GitHub review destination resolver accepts the explicit
`codeReview: {provider:"chatgpt", conversationMode:"inbox", autoSend:false}`
configuration only for inbox consumers. It requires the existing mapped
repository and returns its project IDs with no browser URL. Legacy
conversation routing and ambiguity refusal are unchanged for feature-off
consumers. Strict inbox-only mode excludes every legacy conversation route.
The legacy compatibility module re-exports the inbox role predicate. The human
reviewer's provider proof and memory integration remain Bridge-owned.
