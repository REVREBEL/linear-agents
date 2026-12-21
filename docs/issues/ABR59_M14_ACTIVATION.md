# ABR-59 M14 — Operator-only production activation

## State and authorization

**Source-ready, not activated.** This revision adds a bounded, root-owned Unix IPC authority server, a no-secret Bridge client, root-pinned job/PR/source mapping, and read-only readiness reporting. It creates no privileged running process, database role, migration or production activation. M14 requires explicit operator approval for production credentials, database changes and service activation. The earlier M11 read-only credential canary is not a live M14 memory-write acceptance.

Read-only host audit on November 22, 2026: active `agent-bridge.service` runs as `bridge`, but both `/home/bridge/agent-bridge` and its legacy runtime subdirectory are bridge-writable. The native memU tables are still bridge-owned without RLS; no root-only Python runtime, protected memory client, IPC socket, unit or approved M14 activation manifest exists. Root-only M11 authority state and reviewed checkout do exist.

## Isolation and protocol

The Bridge and its child coding agents share Unix uid `bridge`. Socket group permission alone **cannot** distinguish them. The Python server uses kernel `SO_PEERCRED` to verify the **exact systemd MainPID**, OS uid/gid, PID start ticks, expected `agent-bridge.service` cgroup and immutable, root-owned release entrypoint with all non-writable ancestor directories. Same-uid CLI children, foreign processes, stale PIDs, agent-writable executable paths and unapproved code revisions are denied. Each connection reloads the root-private manifest; activation requires an explicit true gate and exact Git release SHA.

The sole proposed socket is `/run/bridge-memory-authority/bridge.sock` (root:bridge mode 0660 inside root-owned 0750). The standalone client to be copied to `/etc/agent-bridge/verified-memory-host.mjs` imports only Node's built-in `net` module and uses that fixed local endpoint. It has no PEM, OAuth, DB credentials, shell escape or arbitrary URL. No Bridge HTTP endpoint or agent runtime command is introduced.

Requests are one bounded JSON line (2 KiB) with only these operations:

- **repo:** maps a preapproved local repository root to an independently pinned canonical GitHub repository ID.
- **recall:** requires the exact tenant, agent, canonical repo, issue and durable job key for **one** root-approved record. The operator worker loads the root-signed approval, exact confirmed native receipt, scoped restricted DB reader, and matching source.
- **complete:** one advisory issue completion hint. Only an independently pinned issue may match; a root worker separately checks fresh GitHub review/CI, Linear completion and Git provenance before any one-shot commit. An accepted hint is **not** a claim that promotion succeeded.

The root worker accepts an operation, fixed job key and SHA-256 digest of the exact manifest snapshot. It independently verifies the canonical live Bridge admission, reloads the manifest, validates the authority Git SHA and separately pinned source-repository checkout SHA, and invokes M13 with no caller-selected policy, source, PR or credentials. Any partial/uncertain native write remains unreconciled and is never automatically retried. Embeddings stay local through PostgreSQL and Ollama `nomic-embed-text` (768 dimensions).

## Controlled rollout, after separate operator approval

1. **Authorize maintenance.** Approve a reviewed release SHA, change window, private data and global-role backups, isolated restore rehearsal and a fail-closed rollback. Merging this PR does not authorize activation.
2. **Seal the Bridge executable while preserving its runtime data.** The current `/home/bridge` checkout/ancestors are mutable by its agent uid and cannot authenticate root authority. Produce a separately reviewed root-controlled executable release under `/var/lib/bridge-runtime/linear-agent-bridge/agent-bridge.mjs`, with trusted ancestors and an explicit compatibility plan preserving existing `linear-jobs/`, routing and inbox paths. Review the code/data separation and systemd replacement before switching. A hash or chmod of individual files under a writable parent is insufficient. Pin the actual systemd MainPID and `/proc/PID/stat` start ticks after launch.
3. **Install a sealed memU runtime.** Provision independently reviewed, immutable Python dependencies under `/var/lib/bridge-memory-authority-runtime/bin/python`; verify their ownership/symlink chain and local-only embedding configuration. Never run agent-owned packages with root authority.
4. **Rehearse and apply M12 PostgreSQL isolation.** Quiesce connections; protect and test data plus global-role backups. Apply reviewed transactional `002_memu_scope_authority.sql` under a maintenance window; it takes ACCESS EXCLUSIVE table locks and builds unique indexes. Use `003_memu_scope_login.sql` to provision only the approved scope's NOLOGIN roles; install narrowly mapped local peer authentication from OS root, reject other hosts/databases, verify forced RLS and independent ownership, then activate the exact scoped logins. Retain the fail-closed `004_memu_scope_disable.sql` procedure.
5. **Stage the protected client and unit.** Install the reviewed standalone Node client as root:root 0644 with root-owned non-writable ancestors. Install the proposed `verified-memory-authority.service` unit without enabling it. Its root process uses primary group `bridge`, a limited writable set and no general-purpose IPC operations. The unit uses `ProtectHome=read-only` because canonical job-state and task files reside beneath `/home`; `ProtectHome=yes` would make admission verification impossible. Use the reviewed, root-owned checkout at `/var/lib/bridge-memory-authority-code`.
6. **Pin one approved task.** Fill the template at `memory/host-ipc/activation.example.json` with an authenticated admitted `jobKey`, actual completed Linear issue, exact independently approved merged PR head, real required checks and authorized reviewer, reviewed short learning Git blob, four scope fields, the canonical admitted job ledger and the root-approved repo mapping. Pin each source repository as a separate root-owned reviewed checkout and exact Git HEAD SHA. Bind the exact reviewed Git release and newly launched Bridge PID/start ticks. The checked-in example sets `activation:false`. A live private `activation.json` (root:root mode 0600) is created only after explicit operator approval; never put it in Git.
7. **Start one observed canary.** Confirm that a normal same-uid `bridge` shell/agent cannot connect, while the exact live service MainPID can. Only then separately opt into `BRIDGE_VERIFIED_MEMORY_ENABLED=true` through the approved systemd release process. Keep the prior default-off behavior outside the canary.
8. **Verify the live memory lifecycle.** Test one approved independent review/Linear completion and native commit, fresh-process signed recall into a subsequent Bridge session, local embeddings, foreign tenant/repository denials and separately admitted same-repository receivers across agents/issues, no duplicate writes after replay, bounded redacted logs and service restarts. Confirm an error/timeout omits reference material rather than blocking job admission. Use actual trusted evidence, not synthetic fixture responses.
9. **Operator acceptance record.** After all live tests, and only then, record a root-private `m14-acceptance.json` (0600) containing `schemaVersion:1`, `accepted:true`, exact approved `releaseSha`, and seven true outcomes: `livePromotion`, `newSessionRecall`, `foreignScopeDenied`, `duplicateDenied`, `localEmbedding`, `rollbackTested` and `serviceIdentity`. The read-only readiness script validates this exact record, but never creates or guesses it. Mark ABR-59 complete only when all acceptance gates are true.

## Recovery and rollback

Disable the Bridge feature flag and stop the root authority service first. For full database shutdown, quiesce clients, revoke the exact root peer mappings and run `004_memu_scope_disable.sql` to terminate scoped login access while **preserving all native memory and journal rows**. Revoke the operator signing key for subsequent recall, not previously issued text. Reconcile ambiguous native writes manually using the exact journal/file/segment evidence; never retry an uncertain commit. Restart and reapproval require new trusted release and Bridge PID/start ticks, verified RLS, and an independently observed canary.

## Validation

`python3 -m unittest discover -s memory/host-ipc -p 'test_*.py'` verifies manifest bounds, scope and job denials, real Linux peer credentials and protocol framing. `node --test memory/host-ipc/*.test.mjs` verifies Node's independently validated job contract and standalone Unix client against an isolated local fake server. The previous M12/M13 disposable PostgreSQL canary covers native embeddings, independent approval and fresh-process signed recall. No live credential exchanges occur in these source tests.

`python3 memory/host-ipc/readiness.py` produces a **read-only** JSON gate matrix; `--strict` exits nonzero until all operator prerequisites and a recorded live acceptance pass. No command in this source change automatically provisions keys, migrates a database, installs a privileged unit or enables a feature flag.


## Review hardening (PR #278)

- **Root code integrity:** The authority scans the full root-controlled checkout before local imports, rejects symlinks, mutable descendants, dirty tracked files, ignored and untracked files, and requires the exact approved Git SHA. The Node worker dynamically imports its local modules only after the same checks. Source repositories have independent root-owned checkouts and SHA pins, never an implicit fallback to the authority's source code.
- **Admission and manifest integrity:** Each operator-selected job must also match the canonical hashed Bridge ledger and original task file in every admitted dimension. The server passes the SHA-256 of the exact approved manifest to the worker; any intervening rebinding refuses the operation.
- **Durable completion:** A completion hint is persisted and fsynced in the private root intent journal before acknowledgment. Duplicate or partially executed work does not repeat automatically; after restart, queued/running intents become explicit reconciliation tasks. Recall while a promotion is unconfirmed is denied.
- **Resource bounds:** The protected listener limits outstanding handlers to eight, with a four-worker pool. Same-uid agent flooding cannot create an unbounded privileged queue.
- **Database readiness:** Read-only PostgreSQL inspection explicitly targets the production Unix socket `/var/run/postgresql`, port `5433`, database `agent_memory`. It verifies all five reviewed M12 RLS policy definitions by PostgreSQL 18 expression fingerprints, correct group/individual role attributes and grants, exact operator-pinned scope login mappings, and revocation of the legacy Bridge owner's privileges. The disposable M12 canary verifies both accepted roles and denied unauthorized privilege/map mutations.
- **Live readiness:** Requires root authority mode 0700, clean sealed code checkouts, executable Python, a client readable by `bridge`, active exact reviewed systemd unit and effective sandbox, responsive root-controlled Unix socket, current Bridge MainPID/start ticks and separately reviewed Bridge release SHA. An old acceptance record alone cannot pass after a restart.
- **Operation deadlines:** Lookup/notification are bounded to 1.5 seconds; approved read-only recall has an 11-second client limit and 12.5-second Bridge cap, allowing the eight-second native worker plus launch and verification overhead. Failed reads omit optional context, never trigger a retry of a write.

These are tested source properties, not production activation or a live canary.

## Production code/data separation and schema audit correction

The immutable Bridge source must not write mutable `linear-jobs` and agent
workspace files into the root-controlled Git checkout. The reviewed launch
uses `BRIDGE_RUNTIME_PROJECT_DIR` to retain the existing writable
`/home/bridge/agent-bridge/linear-agent-bridge` runtime, while importing
only from the clean Git release at `/var/lib/bridge-runtime`. Its root-owned
`/etc/agent-bridge/bridge.env` must have mode 0640, be group-readable but
non-writable by the bridge Unix account, and be copied from the currently
running service environment under operator supervision. The launcher sources
only that path, clears `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`,
`LD_LIBRARY_PATH`, `BASH_ENV`, `ENV` and `PYTHONPATH`, then executes the
trusted `/usr/bin/node` binary against the reviewed entrypoint. Existing
writable source and job-state remain available for service rollback.

The root authority needs CAP_DAC_READ_SEARCH to inspect the mode-0600
canonical job ledger under `ProtectHome=read-only`. Without it, the old
empty capability bounding set refused job state, and `ProtectHome=yes` would
hide the directory. The authority still cannot alter agent-owned files.

PostgreSQL policy expression fingerprints depend on `search_path` rendering.
The reviewed M12 policy expressions were recorded under `memu,public`. The
read-only M14 SQL gate pins this schema explicitly before comparing the five
fingerprints. This does **not** change policies, schemas or grants; it aligns
the production audit with the disposable cluster's canonical namespace.

Managed-submission release integrity is checked against the immutable
SOURCE_PROJECT_DIR even when writable runtime paths are redirected; the host
binding never accepts the rollback workspace's potentially different Git HEAD
as the trusted executable release.

### PR #279 review closeout: immutable launch boundaries

The sealed Bridge and operator process must retain the canonical systemd
name `agent-bridge.service`. The reviewed template is
`scripts/linux/systemd/agent-bridge.service`, installed over the existing
unit only during an authorized service switch. A separately named
`agent-bridge-sealed.service` would fail peer authentication.

Legacy `RUN_AGENT_PATH` overrides are not permitted for sealed launches:
Antigravity's Python runner and the GitHub shortcut handoff program must
load from immutable `SOURCE_PROJECT_DIR`. The handoff subprocess working
directory is the sealed source root and only minimal non-secret environment
variables are forwarded. The agent-writable runtime retains job state
and agent workspaces, not executable scripts with Bridge authority.

The launcher validates that the legacy data symlink resolves to the exact
expected production directory and contains an existing
`linear-jobs/job-state/*/state.json`. Failure refuses startup rather than
opening a fresh ledger and risking duplicate delivery. `--preflight` checks
that invariant without sourcing credentials or starting a process.

Noninteractive Bash evaluates `BASH_ENV` before executing the script; the
canonical unit strips that variable, along with `ENV`, `SHELLOPTS` and
`BASHOPTS`, in `/usr/bin/env` before starting Bash. Preflight utilities
use absolute `/usr/bin` paths. The pinned `/usr/bin/node` is root-owned,
Node 22.22.1 on the audited host, and requires Node 20+. The shared Volta
shim is `bridge`-writable and must not replace the system interpreter.

The readiness gate reads the actual root authority process capabilities
from `/proc/<pid>/status`, requiring `CapEff`, `CapPrm` and `CapBnd` to
equal only `CAP_DAC_READ_SEARCH`. An updated systemd unit without a restarted
matching process cannot count as activated.

### November 23 live-host reconciliation

The writable workspace moved after the earlier rollout review:
`/home/bridge/agent-bridge` now resolves through a root-owned compatibility
symlink to `/opt/workspaces/linear-agents`. The reviewed sealed launcher pins
the new physical `linear-agent-bridge` runtime directory and refuses a
redirected or empty job ledger.

Operator diagnostics had generated ignored `__pycache__` files in the
root-owned memory-authority checkout, which made the strict verified-checkout
guard fail despite a matching Git SHA. Those generated files were removed;
the reviewed root service now uses `python3 -B` plus
`PYTHONDONTWRITEBYTECODE=1` to preserve the clean-checkout invariant.

The earlier M11 evidence canary does not match a completed canonical Bridge
job in the current ledger. A fresh, actually admitted and independently
reviewed job is required to prove the final M14 live promotion and new-session
recall. Do not use the prior M11 record or a synthetic fixture as a
replacement for an admitted Bridge identity.

### M14 production completion-hint ordering

The canonical source admission check requires reading the admitted original
task JSON *from its existing inbox path*. The pre-M14 `/issue-completed`
cleanup removed the inbox file **before** sending the advisory hint, making
independent promotion impossible for a legitimate finished task. The revised
route now sends the authenticated, issue-only hint first. If and only if
the protected authority confirms a **durable queued intent** for an exact
approved job, the Bridge preserves that issue's task file for root source,
tenant, agent and session attestation. It returns
`memoryVerificationPending: true`; that acknowledgement is **not** a claim
of GitHub approval, persistence or recall. Other issues, missing host,
timeouts and denials continue normal cleanup without bypassing the security
gate. An operator may clean retained canary inbox files only after an
independently verified native commit, new-session recall, and recovery
acceptance, never as part of the request that triggers promotion.


A second (or later) completion callback must not erase source proof if a
previous protected hint was durably accepted. The Bridge persists per-job
`memoryVerificationPending: true` in its existing durable job ledger before
acknowledging retention and honors that marker even on subsequent root
denials, timeouts, or temporary feature disablement. Failure to save the
marker does not trigger normal task deletion. The root operator alone
may clear the marker after receipt verification, new-session recall and
manual reconciliation, never merely because the Worker sent a repeated
cleanup request.


### Exact-job retention and uncertain completion replies

Root completion IPC now returns the **exact job key** for its one approved
issue. A successful response only protects the matching local task.
The root service acknowledges duplicate requests for a previously durable
queued/running/reconcile/completed intent without re-enqueueing the native
write. The exact manifest digest must still match.

A notification timeout or lost response after possible root enqueue is
not a definitive denial. The Bridge durably preserves local task evidence
for the authenticated issue until an operator can reconcile the uncertain
outcome. Explicit root rejection still permits normal cleanup of unrelated,
unmarked tasks. Previously durably retained records remain protected even
during root outages or when the optional feature is disabled. No
acknowledgment, retention marker or original task file is itself evidence
that signed native promotion or a fresh-session recall succeeded.

### Post-restart recall of a completed M14 promotion

After an authorized Bridge restart, re-pin only the current systemd MainPID
and start ticks in the root-owned activation file, and check that the
reviewed code/source SHA and immutable job scope remain unchanged. A
completed historical intent keeps its original full-manifest SHA-256
binding; that byte hash **must not be rewritten** merely to match the
new process PID. The protected root listener permits read-only recall
past this volatility only when that intent is **completed**, while the
immutable worker independently validates the current manifest hash and
signed source approval, exact scope and native row. Non-completed intents
still require reconciliation, and no replayed write is authorized.

The production acceptance audit must demonstrate recall from a fresh
process **after** feature-disable, authority restart, Bridge restart and
new PID/start-tick pinning, not merely before recovery.
