# Context README Architecture, v2 Schema & Resolver System

The Context README Architecture defines how the `agent-bridge` repository and the Ubuntu 26.04 LTS host maintain synchronized, machine-sliceable operational documentation without exposing secrets or conflating documentation with execution authority. By pairing strict YAML frontmatter contracts with deterministic Markdown heading slicing, the system enables both human operators and AI agents to retrieve exact, scope-appropriate context across repository folders (`repo.*`) and `/opt` host roots (`host.*`).

---

## 1. System Purpose & Source-of-Truth Contract

The Context README system serves as a read-only, Git-backed documentation index for every operational boundary on the server. Repository READMEs (`repo.*`) document source-controlled application modules, schemas, and scripts, while host-root READMEs (`host.*`) document the runtime layout, ownership rules, and service controls of `/opt` directories and daemons.

### 1.1 Read-Only Documentation Boundary
Context READMEs carry **zero runtime or execution authority**. A document's presence, frontmatter metadata, or dependency graph never grants a process permission to execute binaries, access secrets, read databases, or dispatch jobs. All secrets—including API keys, OAuth tokens, PostgreSQL DSNs, and 1Password Connect credentials—are excluded from Context READMEs; documents record environment variable **names**, defaults, and non-secret paths only, marking sensitive values as `*(secret — set in host env)*`.

### 1.2 The Managed-Source Marker Contract
Host-root READMEs installed under `/opt` are authored and reviewed in Git inside `templates/context/host-roots/<folder>/README.md`, never edited ad hoc on the live filesystem. Every host-root README carries an exact HTML comment marker immediately below its YAML frontmatter:

```html
<!-- Managed source: templates/context/host-roots/<folder>/README.md -->
```

This marker binds the live `/opt` document back to its reviewed Git origin. During reconciliation, the host-root installer verifies that the marker is present, matches the expected Git source path, and passes schema validation against `context-frontmatter.schema.json` (`urn:revrebel:schemas:agent-context-frontmatter:v2`).

### 1.3 Git-to-Host Reconciliation Workflow
Synchronization between the Git repository and the live `/opt` filesystem follows a deliberate, operator-invoked pipeline with no automatic background overwriting:

1. **Author & Validate in Git:** Authors draft or update `README.md` files using the Context README & Schema Factory playbook (`PLAYBOOK_CONTEXT_README_FACTORY.md`) and register new document IDs in `.agents/context.yaml`. Automated validation (`validate-context-contract.py` and `agent-context validate`) checks all frontmatter fields, root aliases, and dependency cycles without mutating the host.
2. **Publish Managed Templates:** The operator runs `scripts/publish-context-templates.py --apply` from the reviewed Git `HEAD` checkout to copy tracked `.md`, `.json`, and `.yaml` templates from `templates/context/` into `/opt/state/services/agent-bridge/context/` (or the configured templates target) alongside a deterministic `.managed-context.json` manifest recording the Git commit SHA, per-file SHA-256 digests, file sizes, and a tree digest. The publisher reads committed `HEAD` blobs directly to prevent unreviewed working-tree edits from being attributed to a Git revision.
3. **Reconcile Host-Root READMEs:** The operator runs `scripts/reconcile-host-root-readmes.py --check` to detect missing or drifted `/opt` READMEs, followed by `--apply` to install reviewed host-root documents atomically while preserving timestamped backups (`README.md.backup-<ns>`) whenever an existing file changes.

---

## 2. Manifest Mapping (`.agents/context.yaml`)

The `.agents/context.yaml` manifest at the repository root acts as the single routing registry for the `agent-context` resolver. It maps abstract root aliases (`repo` and `host-*`) to environment-overridable filesystem paths, binds every document ID to its root-relative path, and defines named entrypoints for common operational queries.

### 2.1 Canonical `.agents/context.yaml` Configuration
Aligned to the single-root `/opt` host layout, the manifest defines explicit root aliases for shared binaries, toolchains, immutable services, durable state (including service configs), and collaborative workspaces—strictly excluding `/opt/secrets/` and `/opt/cache/`:

```yaml
contextVersion: 1
project: agent-bridge
roots:
  repo:
    path: .
    required: true
  host-bin:
    environment: AGENT_CONTEXT_BIN_ROOT
    default: /opt/bin
    required: false
  host-tools:
    environment: AGENT_CONTEXT_TOOLS_ROOT
    default: /opt/tools
    required: false
  host-services:
    environment: AGENT_CONTEXT_SERVICES_ROOT
    default: /opt/services
    required: false
  host-state:
    environment: AGENT_CONTEXT_STATE_ROOT
    default: /opt/state
    required: false
  host-workspaces:
    environment: AGENT_CONTEXT_WORKSPACES_ROOT
    default: /opt/workspaces
    required: false
documents:
  repo.bootstrap: {root: repo, path: .agents/README.md}
  repo.agents: {root: repo, path: agents/README.md}
  repo.bridge: {root: repo, path: bridge/README.md}
  repo.jobs: {root: repo, path: jobs/README.md}
  repo.memory: {root: repo, path: memory/README.md}
  repo.memory.migrations: {root: repo, path: memory/migrations/README.md}
  repo.memory.scripts: {root: repo, path: memory/scripts/README.md}
  repo.integrations: {root: repo, path: integrations/README.md}
  repo.integrations.litellm: {root: repo, path: integrations/litellm/README.md}
  repo.integrations.openrouter: {root: repo, path: integrations/openrouter/README.md}
  host.bin: {root: host-bin, path: README.md}
  host.tools: {root: host-tools, path: README.md}
  host.services: {root: host-services, path: README.md}
  host.state: {root: host-state, path: README.md}
  host.workspaces: {root: host-workspaces, path: README.md}
  host.service.1password-connect: {root: host-services, path: 1password-connect/README.md}
  host.service.agent-bridge: {root: host-services, path: agent-bridge/README.md}
  host.service.agent-connect: {root: host-services, path: agent-connect/README.md}
  host.service.memu: {root: host-services, path: memu/README.md}
  host.service.openchamber: {root: host-services, path: openchamber/README.md}
  host.service.opencode: {root: host-services, path: opencode/README.md}
  host.service.perch-mcp: {root: host-services, path: semantic-perch-intelligence-mcp/README.md}
  host.agents.state: {root: host-state, path: agents/README.md}
entrypoints:
  default: repo.bootstrap
  profiles: repo.agents
  deployment: repo.bridge
  memory: repo.memory
  integrations: repo.integrations
  runtime: host.services
```

### 2.2 Root Alias & Environment Override Reference
Every host root is marked `required: false` in `.agents/context.yaml` so the resolver can validate repository contracts in CI or on developer workstations where `/opt` host trees are absent, while resolving live host documents on the Ubuntu 26.04 server.

| Root Alias | Default Host Path | Environment Override | Required | Boundary Scope |
| :--- | :--- | :--- | :--- | :--- |
| `repo` | `.` (Git root) | `AGENT_CONTEXT_REPO_ROOT` | `true` | Version-controlled `agent-bridge` repository files |
| `host-bin` | `/opt/bin` | `AGENT_CONTEXT_BIN_ROOT` | `false` | Shared `PATH` entrypoint symlinks and wrappers |
| `host-tools` | `/opt/tools` | `AGENT_CONTEXT_TOOLS_ROOT` | `false` | Shared read-only toolchains and host operator scripts |
| `host-services` | `/opt/services` | `AGENT_CONTEXT_SERVICES_ROOT` | `false` | Immutable service deployments and `docker-compose.yml` stacks |
| `host-state` | `/opt/state` | `AGENT_CONTEXT_STATE_ROOT` | `false` | Durable service and agent runtime state documentation |
| `host-workspaces` | `/opt/workspaces` | `AGENT_CONTEXT_WORKSPACES_ROOT` | `false` | Collaborative `agent-bridge` Git checkouts and worktrees |

---

## 3. Frontmatter v2 Schema & Classification Rules

Every Context README begins with a YAML frontmatter block wrapped in `---` delimiters containing a single top-level `context` object. Under `urn:revrebel:schemas:agent-context-frontmatter:v2`, `additionalProperties` is `false`: all 11 fields are mandatory, and any unrecognized key fails validation.

### 3.1 Required Frontmatter v2 Keys
The table below specifies every required key, its type constraint, and its operational purpose in validation and mixed-depth retrieval.

| Key | Type & Constraint | Validation Rule | Purpose |
| :--- | :--- | :--- | :--- |
| `id` | `string` (`^[a-z][a-z0-9.-]+$`) | Prefix with `host.` for `/opt` roots/services or `repo.` for Git folders; must match `.agents/context.yaml` | Stable cross-document identifier for dependency resolution |
| `version` | `integer` (`const: 2`) | Must be integer `2` | Selects v2 touchpoint metadata and tier-slicing rules |
| `title` | `string` (`minLength: 1`) | Concise `<Name> — <one-line purpose>` | Human-readable header in rendered context bundles |
| `folder_type` | `enum`: `parent`, `supporting`, `specific` | Exact enum match | Drives `--parent-depth`, `--other-depth`, and `--depth-by-type` |
| `category` | `enum`: `application`, `support`, `config`, `scripts`, `docs`, `infra` | Exact enum match | Determines template choice (`service` vs. `folder`) |
| `linked_domains` | `array` of `string` (`1..3` unique items, `^[a-z][a-z0-9-]*$`) | Lowercase kebab-case domain slugs | Surfaces cross-domain dependencies in `touchpoint` output |
| `summary` | `string` (`10..160` chars, `^[^\r\n]+$`) | Single line, no newlines | Rendered verbatim as the 1-line summary in `--depth touchpoint` |
| `topics` | `array` of `string` (`>= 1` unique items) | Case-insensitive search/retrieval tags | Matched by `agent-context --topic <topic>` |
| `requires` | `array` of `string` (unique `documentId`s; `[]` if none) | Must resolve to valid IDs without cycles | Transitive prerequisite documents pulled automatically |
| `applies_to` | `array` of `string` (`>= 1` glob pattern) | Root-relative globs (e.g., `["opencode/**"]`) | Matched by `agent-context --path` and `--files-changed` |
| `update_on` | `array` of `enum` (`>= 1` unique items) | Subset of `behavior`, `contracts`, `configuration`, `dependencies`, `security`, `deployment` | Signals which code/config changes require updating the README |

### 3.2 Classification & Template Selection Rules
Selecting the correct template and `folder_type` keeps token density predictable across the resolver graph:

- **Service Template (`service.README.template.md`):** Required whenever `category: application` or the directory houses a runnable daemon, MCP server, or service runtime (such as `/opt/services/opencode/` or `/opt/services/memu/`). Its `Quick Facts` table records `Home / Root`, `Config Dir`, `Runtime`, `Startup`, `Network`, `Global Standards`, and `Depends On`, and includes a `## Debugging & Health Checks` section with `systemctl` and loopback verification commands.
- **Folder Template (`README.template.md`):** Required for `category` values `support`, `config`, `scripts`, `docs`, and `infra` (such as `/opt/tools/`, `/opt/state/services/`, `memory/migrations/`, or `.agents/`). Its `Quick Facts` table records `Role`, `Context ID`, `Env Override`, and `Depends On`. If a section such as `## Debugging & Health Checks` does not apply to a static `docs` folder, it is omitted rather than padded.
- **Folder Type Assignment (`folder_type`):** Assign `parent` to primary applications, top-level `/opt` roots, or major architectural domains; `supporting` to shared tooling, infrastructure, and cross-cutting libraries; and `specific` to narrow leaf subdirectories such as `config/`, `migrations/`, or `scripts/`.

### 3.3 Context README Factory Handback Bundle
When generating or updating a Context README from raw directory trees or service notes via `PLAYBOOK_CONTEXT_README_FACTORY.md`, authors and AI helpdesk assistants produce a standardized four-block handback bundle:

1. **Block A (Ready-to-Save `README.md`):** Complete Markdown document with valid v2 YAML frontmatter, locked `##` headings, zero secrets, and zero history references.
2. **Block B (`.agents/context.yaml` Registration Entry):** Exact YAML snippet registering the document `id`, `root`, and `path`.
3. **Block C (Touchpoint Preview):** Exact three-line `--depth touchpoint` preview (`<folder>/ | <folder_type> | <category>`, `Domains: <d1>, <d2>, <d3>`, and `<summary>`) to verify token density.
4. **Block D (Flags, Conflicts & Missing Facts):** Explicit list of scrubbed secrets, port/path discrepancies, or `<VERIFY: ...>` placeholders requiring human confirmation prior to commit.

---

## 4. Locked H2 Headings & 4-Tier Depth Slicing

The `agent-context` CLI (`scripts/agent_context_cli.py` + `scripts/context_resolver.py`) deterministically slices Markdown bodies by matching exact second-level (`##`) headings. If a heading deviates from the canonical `TIER_SECTIONS` list, it is excluded from `summary` and `overview` slices, making strict heading conformance essential.

### 4.1 Locked H2 Heading to Tier Mapping
Every v2 README uses these exact `##` headings in order so `apply_depth_slice()` returns complete, predictable context at each depth tier:

| Depth Tier (`--depth`) | Included Frontmatter / Sections | `truncated` Flag | Operational Use Case |
| :--- | :--- | :--- | :--- |
| `touchpoint` | Frontmatter metadata only (`folder_type`, `category`, `linked_domains`, `summary`); `content: null` | `true` | Minimal 3-line awareness of adjacent or prerequisite directories |
| `summary` | `## Quick Facts`, `## Ownership Boundaries` | `true` | Fast verification of what a folder owns, excludes, and depends on |
| `overview` | `## Quick Facts`, `## Ownership Boundaries`, `## Directory Layout`, `## Service & CLI Controls` | `true` | Standard working context for layout orientation and `systemctl`/CLI usage |
| `full` | All sections, adding `## Environment & Configuration`, `## Debugging & Health Checks`, `## References` | `false` | Complete operational specification for the primary target of a task |

The `TIER_SECTIONS` map also recognizes `## Contents` and `## Common Commands` at the `overview` tier, while all v2 documents standardize on `## Directory Layout` and `## Service & CLI Controls`.

### 4.2 Mixed-Depth Precedence & Token-Bloat Prevention
Loading `full` Markdown bodies for every transitive `requires` dependency in a large orchestration graph wastes context window tokens on peripheral folders. The CLI resolves each document's effective depth via `resolve_depth_for_doc()` using a strict three-level precedence order: **`--depth-by-type`** (highest) overrides **`--parent-depth` / `--other-depth`**, which in turn override **`--depth`** (default: `full`).

- **`--depth-by-type parent=full,supporting=summary,specific=touchpoint`:** Assigns a distinct depth tier to each `folder_type` enum value.
- **`--parent-depth full --other-depth touchpoint`:** Delivers the complete operational spec for `parent` domains while compressing `supporting` and `specific` dependencies to 3-line touchpoints.
- **`--depth <tier>`:** Applies a uniform tier across all matched documents when `--parent-depth`, `--other-depth`, and `--depth-by-type` are not specified.

Every sliced JSON entry includes `depth`, `truncated`, `includedSections`, and `availableSections`, allowing agents to see which deeper headings exist on disk if a follow-up `--path` query is needed.

---

## 5. Host-Root & Service README Inventory

Every top-level operational root under `/opt` and every core platform service maintains a Git-managed `host.*` README. Because `/opt/secrets/` (`0700 root:root`) and `/opt/cache/` (disposable rebuildable artifacts) do not participate in context bundles, they have no `host.*` context roots; their rules are documented within `host.state`, `host.services`, and `host.tools`.

| Context ID | Live Host Path | Git Managed Source | `folder_type` / `category` | `requires` | Reconciliation Command |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `host.bin` | `/opt/bin/README.md` | `templates/context/host-roots/bin/README.md` | `supporting` / `support` | `[]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.tools` | `/opt/tools/README.md` | `templates/context/host-roots/tools/README.md` | `supporting` / `support` | `["host.bin"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.services` | `/opt/services/README.md` | `templates/context/host-roots/services/README.md` | `parent` / `infra` | `["host.bin", "host.tools"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.state` | `/opt/state/README.md` | `templates/context/host-roots/state/README.md` | `supporting` / `infra` | `["host.services"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.workspaces` | `/opt/workspaces/README.md` | `templates/context/host-roots/workspaces/README.md` | `parent` / `support` | `["host.tools"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.agents.state` | `/opt/state/agents/README.md` | `templates/context/host-roots/state-agents/README.md` | `specific` / `infra` | `["host.state"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.service.1password-connect` | `/opt/services/1password-connect/README.md` | `templates/context/host-roots/services/1password-connect/README.md` | `parent` / `application` | `["host.services"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.service.agent-bridge` | `/opt/services/agent-bridge/README.md` | `templates/context/host-roots/services/agent-bridge/README.md` | `parent` / `application` | `["host.services", "host.state"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.service.agent-connect` | `/opt/services/agent-connect/README.md` | `templates/context/host-roots/services/agent-connect/README.md` | `parent` / `application` | `["host.services", "host.state"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.service.memu` | `/opt/services/memu/README.md` | `templates/context/host-roots/services/memu/README.md` | `parent` / `application` | `["host.services", "host.service.1password-connect"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.service.openchamber` | `/opt/services/openchamber/README.md` | `templates/context/host-roots/services/openchamber/README.md` | `parent` / `application` | `["host.services", "host.service.opencode"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.service.opencode` | `/opt/services/opencode/README.md` | `templates/context/host-roots/services/opencode/README.md` | `parent` / `application` | `["host.services", "host.state"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |
| `host.service.perch-mcp` | `/opt/services/semantic-perch-intelligence-mcp/README.md` | `templates/context/host-roots/services/semantic-perch-intelligence-mcp/README.md` | `parent` / `application` | `["host.services", "host.service.1password-connect"]` | `python3 scripts/reconcile-host-root-readmes.py --apply` |

---

## 6. Authoring, Validation & Operations Commands

All validation, retrieval, reconciliation, template publishing, and handoff operations use deterministic CLI scripts under `scripts/` (and the shared `/opt/bin/agent-context` entrypoint).

### 6.1 Validation & Contract Verification
Run these read-only commands before committing README edits or deploying host changes. `validate` checks schemas, root aliases, duplicate IDs, and dependency cycles without reading optional host trees and never accepts `--allow-partial`:

```bash
# Validate manifest, v2 frontmatter schemas, H2 headings, and dependency graph
agent-context validate
python3 scripts/validate-context-contract.py
```

### 6.2 Context Retrieval & Mixed-Depth Slicing
Use `--topic`, `--path`, or `--files-changed` to assemble a deterministic context bundle. Append `--format json` for machine-readable output or `explain` to inspect selection reasons without document bodies:

```bash
# Retrieve by topic with mixed-depth slicing (parent full, dependencies touchpoint)
agent-context --topic profiles --parent-depth full --other-depth touchpoint

# Retrieve by exact file or folder path with explicit per-type depths
agent-context --path memory/migrations/001_agent_checkpoints.sql \
  --depth-by-type parent=full,supporting=summary,specific=touchpoint

# Retrieve owners for uncommitted Git changes relative to HEAD
agent-context --files-changed --depth overview

# Explain path selection provenance in JSON without returning README bodies
agent-context --path agents/registry.json --format json explain

# Opt-in partial bundle when an optional host root is unavailable
agent-context --topic profiles --allow-partial --format json
```

### 6.3 Host-Root Reconciliation & Managed Template Publishing
Run these commands from the reviewed Git checkout on Ubuntu to compare or synchronize `/opt` host-root READMEs and managed templates:

```bash
# 1. Validate all host-root README sources against the v2 schema and manifest
python3 scripts/reconcile-host-root-readmes.py --validate

# 2. Read-only drift check comparing Git sources against live /opt READMEs
python3 scripts/reconcile-host-root-readmes.py --check

# 3. Explicitly install reviewed host-root READMEs into /opt (retains .backup-<ns> on change)
python3 scripts/reconcile-host-root-readmes.py --apply

# 4. Validate, diff, and publish tracked templates/context/ files + .managed-context.json
python3 scripts/publish-context-templates.py --validate
python3 scripts/publish-context-templates.py --check
python3 scripts/publish-context-templates.py --apply
```

### 6.4 Versioned Agent Context Handoffs
When transferring a task between AI agents or resuming work in a fresh session, package the pinned Git commit, resolved context bundle, and SHA-256 digests into a verifiable handoff artifact, then verify the receiver's checkout against the pinned commit bytes. Explicit partial handoffs require `--allow-partial` on both `create` and `verify`:

```bash
# Create a complete versioned handoff envelope (Markdown or JSON)
python3 scripts/agent-context-handoff.py create \
  --repo-root . \
  --repository REVREBEL/linear-agents \
  --message-file HANDOFF_MESSAGE.md \
  --path bridge/README.md \
  --format markdown \
  --output HANDOFF.md

# Verify a received handoff against the pinned commit in a target checkout
python3 scripts/agent-context-handoff.py verify \
  --input HANDOFF.md \
  --repo-root /opt/workspaces/linear-agents \
  --check-source
```
