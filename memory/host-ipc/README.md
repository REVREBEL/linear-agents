# M14 verified-memory host boundary

This directory is a **source-only** review artifact until explicit operator activation under [M14](../../docs/ABR59_M14_ACTIVATION.md). It must never be invoked from a mutable coding-agent checkout as root.

- `authority-server.py` is the root-owned Linux AF_UNIX server, requiring an exact systemd MainPID and start-time pin plus a fully trusted executable release. It accepts one bounded request and never trusts a shared `bridge` UID or a caller-supplied PR, source, repository mapping or scope.
- `verified-memory-host.mjs` is a standalone, credential-free Node Bridge client intended for installation by the operator at `/etc/agent-bridge/verified-memory-host.mjs`.
- `activation-contract.mjs` and `operator-worker.mjs` recheck the release SHA before invoking the M13 signed approval and M12 restricted PostgreSQL adapter. Promotion remains pinned to its independently admitted source job; read-only recall derives a fresh receiver from the canonical Bridge ledger and task.
- `activation.example.json` has `activation:false`, dummy identities and no secrets. The live root-owned manifest must be reviewed and created separately.
- `verified-memory-authority.service` is a non-deployed systemd example for operator review.
- `readiness.py` is a read-only live host gate reporter that never enables a service or certifies acceptance from synthetic fixtures.
- `test_authority_server.py`, `test_readiness.py`, `activation-contract.test.mjs` and `verified-memory-host.test.mjs` exercise fixed protocol, identity isolation, malicious inputs and default-denied behavior.

Run the Python and Node offline tests as described in the M14 contract. The separate M12/M13 disposable PostgreSQL canary proves native persistence and new-process recall without using the production DB or any live app secrets.

## M14 review hardening


The privileged operator worker is launched using the root-owned `/usr/bin/node` system binary, not the mutable Volta-managed `/opt/bin/node` shim. The restricted memU persistence factory verifies the Node executable and its ancestor directories before opening a scoped PostgreSQL connection; using the Volta shim causes that trust check to fail closed.

The source-only authority additionally requires fully root-owned and clean Git checkouts for the authority modules and for each separately pinned approved learning repository (`integrity.py`), live canonical admission matching the durable job ledger and the retained task (`admission.py` / `admitted-canonical-job.mjs`), and an exact raw manifest digest bound between IPC admission and privileged worker. The server verifies all dependencies before loading local Python modules; the Node worker uses dynamic imports only after sealing its complete executable checkout.

`intent.py` persists and fsyncs completion hints before acknowledgment, blocks automatic ambiguous retries, and marks queued/running records as requiring operator reconciliation on restart. `db-gate.sql` checks the exact PostgreSQL 18 policy fingerprints, role grants and approved per-scope login mappings; `verify-db-gate-fixture.py` tests authorized and unauthorized grants against an isolated cluster. The active systemd unit uses `ProtectHome=read-only` only to inspect canonical Bridge job evidence, never to write agent files. Live service health, changed Bridge PID/release, stale sockets and incorrect unit/sandbox settings all cause readiness failure.

See [M14 controlled rollout](../../docs/ABR59_M14_ACTIVATION.md) for the separate operator and production canary gates.

## M14 production readiness corrections

`db-gate.sql` explicitly selects `search_path=memu,public` to make five
PostgreSQL 18 policy fingerprints invariant to the live session's default
schema path. The native policies remain unchanged. The operator unit allows
**only CAP_DAC_READ_SEARCH** to read the Bridge-owned mode-0600 canonical job
ledger under `ProtectHome=read-only`; it retains `NoNewPrivileges=true` and
does not grant CAP_DAC_OVERRIDE or any right to modify agent-owned job data.

The live authority readiness audit reads the actual running
`/proc/<MainPID>/status`, requiring `CapEff`, `CapPrm` and `CapBnd` to
contain only `CAP_DAC_READ_SEARCH` (bit 2). Updating the unit file without
restarting the active authority cannot satisfy this gate. The sealed Bridge
unit must retain the canonical name `agent-bridge.service` for peer
authentication and PID/start-time validation.

### Live-host Python bytecode protection

The root-owned Git checkout must contain **no ignored Python cache artifacts**:
`reviewed_checkout` rejects any such files. The reviewed authority service
runs `/usr/bin/python3 -B` with `PYTHONDONTWRITEBYTECODE=1`, preventing local
imports from introducing `__pycache__` into the sealed source checkout.
Readiness checks the exact reviewed `ExecStart`. For operator diagnostics,
use `python3 -B` against the protected source tree.

### PR #280 active-process and unit-directive review

M14 readiness now verifies **both the reviewed systemd unit and the actual
authority MainPID**. The active process must expose the exact three
`/proc/<pid>/cmdline` arguments (`/usr/bin/python3`, `-B`, and the approved
absolute `authority-server.py` path) and must actually carry precisely one
`PYTHONDONTWRITEBYTECODE=1` entry in `/proc/<pid>/environ`. Reloading a new
unit without restarting the old process cannot establish this invariant.
The effective `ExecStart` must match the full reviewed executable argv,
not merely the interpreter or `-B` prefix. Tests verify the correct script,
wrong script and extra-argument refusals, a stale process, and environment
mismatches. Service-file tests inspect active `Environment=` and
`ExecStart=` directives by line, so comments containing correct-looking
settings cannot satisfy the security test.


### Exact pinned job and uncertain response handling

The root completion IPC returns the exact approved `jobKey`, not just a
boolean. Duplicate requests for an already-fsynced intent are acknowledged
with that job identity without scheduling another native commit. A changed
manifest digest is refused. The no-secret client distinguishes an explicit
root denial from a timeout, lost reply or malformed response. Uncertainty
cannot authorize memory, but requires temporary preservation of source
evidence in case the root already queued a write. Per-job durable retention
survives subsequent cleanup callbacks and can only be cleared during
reviewed operator closeout.

### M14 post-restart signed recall and completed intent digest

A successfully **completed** root intent was bound to the full activation
manifest digest at commit time. That original digest includes the volatile
Bridge `MainPID` and `startTicks`. Normal production restart requires
re-pinning those fields, which changes the manifest bytes even when the
reviewed executable, source, issue, scope, reviewer and approved memory
are unchanged.

For **read-only recall only**, a completed intent may therefore have an
older manifest digest. Every recall still verifies the **current** manifest
digest in both root IPC and the immutable operator worker, the actual
Bridge MainPID/start tick, canonical admission evidence, root-owned release
and source checkout, the signed approval receipt, the exact originating four-dimensional
job/source scope, repository-scoped PostgreSQL RLS and matching agent provenance. An `intent` in `queued`, `running` or `reconcile`
remains denied. A changed digest never authorizes another memory write:
duplicate completion scheduling stays bound to the original digest and
the native journal's one-shot commit/confirmed markers.

## ABR-119 immutable Bridge migration gate

The memory authority must pin the reviewed immutable Bridge Git checkout at
`/opt/services/agent-bridge`. The accepted manifest must refer to the exact
`/opt/services/agent-bridge/linear-agent-bridge/agent-bridge.mjs` entrypoint,
its reviewed commit SHA, and the **current** verified Bridge listener PID and
start ticks. The authority refuses writable ancestors, absent Git metadata,
unreviewed release bytes, a mismatched PID, or an invalid canary.

Changing an entrypoint path does not activate the memory authority. Its
root-owned operator acceptance record and live canary must be revalidated
after the service migration. Never substitute the root 1Password bootstrap
supervisor PID for the non-root Node listener identity.


## ABR-118 / ABR-143 — independent source and receiver authorization

For read-only recall, each memory source remains independently pinned to its
reviewed PR, source Git SHA, signature, source scope and confirmed native
persistence receipt. A receiving agent does not need to reuse or select a
historical source job. It presents only its own job key and repository route
to protected IPC. The root server authenticates the peer and Bridge MainPID,
derives the receiver tenant/agent/repository/issue from its canonical ledger
and task, and rejects caller-supplied scope fields.

The sealed Node worker independently repeats that derivation from the
root-pinned repository map and canonical Bridge records. It then invokes
`createHostMemoryRecallAuthority` and `createRestrictedMemuRecall` directly
with the freshly admitted receiver scope. The signed approval store selects
verified sources across the same tenant/repository; PostgreSQL reader RLS
enforces tenant/repository boundaries and source agent/issue provenance is
retained in each untrusted-reference envelope. The reader exposes no commit,
promotion, GitHub or Linear write capability.

Promotion remains a separate source-job operation with the original pinned
job, fresh review/CI/Linear verification, one-shot native commit and signed
approval. A recall request cannot initiate or replay promotion. The root
SO_PEERCRED/MainPID check, current manifest digest and immutable release
verification remain mandatory. Unknown, failed, missing, mismatched and
foreign-scoped receivers fail closed.

## ABR-135 — canonical human reviewer admissions

An optional root-manifest `reviewer` object pins exactly `linearUserId` and
`githubLogin`. A source with agentId `chatgpt` must use
`chatgpt-review:<64-hex-reviewId>` and jobId equal to the review ID. It is
validated in the existing runtime review inbox, not the CLI job ledger.
Both Python IPC and the sealed Node worker require the reviewed state,
same pinned principal, four-part scope, mapped repository root, exact PR
number and SHA, original issue pin, distinct outcome-specific proof digest,
and a published reviewer receipt strictly after admission with exact
timestamps. The root worker still independently checks actual PR merge,
permitted reviewer, CI, Linear completion, source bytes, signed approval and
restricted native persistence.

A receiver is independently derived from the current review-inbox record
and its durable claim proof; it does not need to be a distinct historical
source job or completed promotion intent. Recall remains read-only and cannot
initiate promotion. Non-reviewer manifest entries retain the existing
canonical job checks.

### Fresh human-review receiver admission (ABR-143)

Human-review recall uses a **fresh claim**, not the completed-review source
admission used by promotion. The protected Python IPC and sealed Node worker
independently validate the same review-inbox claim before allowing recall:

- The receiver key is `chatgpt-review:<review-id>`; the inbox record must be
  in `claimed` state and its `claimedAt` timestamp must be no more than
  15 minutes old (and not in the future).
- The claim must match the operator-pinned Linear reviewer, the ChatGPT
  reviewer role, the receiver's tenant/agent/repository/issue scope, the
  repository-root mapping, the PR URL/number and head SHA, and the associated
  project.
- The review session must carry the matching job key, reviewer identity,
  claim proof comment ID and challenge digest. Caller-supplied scope fields
  are never used to establish receiver identity.
- A stale, missing, completed, mismatched or malformed claim is denied.
  The receiver must establish a fresh claim and retry.
- This claim-only predicate is for **read-only recall**. Promotion sources
  continue to require the separate completed-review state, published review
  evidence and outcome-specific completion proof. A receiver claim cannot
  authorize or trigger promotion.

Keep the Python and Node predicates and their regression tests in parity.

### Mock source admission

Both the Python IPC gate and Node promotion worker require a Mock source to match the mapped repository, issue, tenant, canonical ledger key, exact 64-hex delivery/job identity, retained protected `mock/<delivery>.json` runtime envelope, and nonempty matching UUID session. A workspace inbox, missing envelope, or different delivery is rejected; other source and receiver policies are unchanged. Mock's session callback does not clear the envelope. Complete the source issue only after the approved source is pinned and the retention-capable release is active; the protected completion hint then retains the envelope durably for promotion.
