# Linear initiative/project routing

This folder contains the local router and [routing.example.json](routing.example.json), generated using live Linear project and initiative IDs on 2026-10-20.

## Install the local routing configuration

Copy the example into the **live bridge directory** as `routing.json` (do not replace the active `agent-bridge.mjs` on your Mac until a planned restart and test). The bridge reads this file at job-delivery time, so mapping edits do not require Worker redeployment:

```bash
cp routing.example.json routing.json
```

If your live bridge folder is `~/linear-agent-bridge/`, use:

```bash
cp linear-agent-bridge/routing.example.json ~/linear-agent-bridge/routing.json
```

Edit `projectsRoot` to the **parent directory of local repository checkouts**. Example: `/absolute/path/to/projects`.

The configuration is keyed by Linear's **UUIDs** rather than project titles. Each entry in `initiatives` maps an initiative to an approved repository. Projects can either select a mapped initiative or declare an explicit approved `repository` for a standalone project. Each project also sets a **repository-relative** scope and optional `launchFromScope`:

```json
{
  "version": 1,
  "projectsRoot": "/absolute/path/to/projects",
  "initiatives": {
    "a7f15d16-f380-40d1-9bc8-c20021feb486": {
      "name": "Metrics",
      "repository": "REVREBEL/Metrics-Core"
    }
  },
  "projects": {
    "6bbdbe08-8af9-42cd-8055-bf31be23057e": {
      "name": "11 — Data Architecture Documentation",
      "initiativeId": "a7f15d16-f380-40d1-9bc8-c20021feb486",
      "scope": "apps/docs",
      "launchFromScope": false
    }
  }
}
```

A standalone project without a Linear initiative can be configured directly:

```json
{
  "projects": {
    "9e86240e-75b8-4df2-8f54-97988f3b22e5": {
      "name": "Skills Library Taxonomy & Architecture",
      "repository": "REVREBEL/YOUR-VERIFIED-REPOSITORY",
      "scope": ".",
      "launchFromScope": false
    }
  }
}
```

Replace the repository placeholder with the verified checkout name under `projectsRoot`. The bridge still rejects missing project IDs, unknown repositories, conflicting initiative mappings, and paths outside the repository root. For ChatGPT `new-per-issue`, `chatgpt.projectUrl` must be the base `/g/g-p-...` Project URL. For persistent conversation context, use `chatgpt.conversationMode: "reuse-existing"` with the full `/g/g-p-.../c/...` URL of the conversation to continue. Editing the ignored `routing.json` does not require restarting the bridge.

`launchFromScope: false` intentionally starts the agent at the **repository root** for Git/workspace trust and consistent CLI project memory. The task prompt still identifies the relevant app subfolder. Set `true` **only** if an agent's trusted session is specifically established at that subfolder.

### Role-based conversation settings (migration)

A project can define independent `agent` and `codeReview` role settings. Each role has a `provider` (`antigravity` or `chatgpt`) and `conversationMode` (`reuse-existing` or `new-per-issue`). Optional `projectName` records the provider-specific project name (metadata only for Antigravity); optional `projectId` records the provider project ID. For ChatGPT, when `projectId` is set, it must equal the project ID embedded in the URL. Use `conversationId` for Antigravity and `conversationUrl` for a ChatGPT conversation. ChatGPT's existing `projectUrl` is also supported.

```json
{
  "agent": {
    "provider": "antigravity",
    "projectName": "skills-rebuild",
    "conversationMode": "reuse-existing",
    "conversationId": "3f730eb2-d0a7-45e5-8ce5-ce07aeb0c9c9"
  },
  "codeReview": {
    "provider": "chatgpt",
    "projectId": "g-p-PROJECT_ID",
    "conversationMode": "reuse-existing",
    "conversationUrl": "https://chatgpt.com/g/g-p-PROJECT_ID/c/CONVERSATION_ID",
    "autoSend": false
  }
}
```

The `agent` role's Antigravity conversation ID is reused by all Linear issues mapped to the project; such runs are queued by conversation ID to prevent concurrent use. Without an explicit Antigravity ID, the existing same-session and optional issue-recovery behavior remains in place. Legacy project-level `chatgpt` settings remain supported when `agent.provider` is not `chatgpt`.

**Current limitation:** The local bridge's execution provider is determined by the incoming Worker host. The `codeReview` role is parsed and persisted for routing metadata but does not yet dispatch code-review events to the configured provider. Likewise, setting `agent.provider` does not reassign the Linear issue to that provider. These require a separate event-routing integration.

### Mappings requiring local verification

- Metrics: `Metrics-Core` is grounded in the sample Linear issue; Docs `apps/docs` is explicitly named there. Other Metrics projects are provisionally scoped to `.` until the correct monorepo subfolder is confirmed.
- Custom Booking Engine / Mew API: mapped to `REVREBEL/urban-cowboy-booking-engine`, default root scope.
- GuestBridge: the initiative and 11 project IDs are real, but the local GitHub repository name has **not** been verified. `REPLACE_WITH_VERIFIED_REPOSITORY` deliberately fails validation instead of dispatching to a guessed folder.

### Required Worker changes

All five Workers now query Linear for the assigned issue's project ID and initiative IDs using the app OAuth installation. The bridge requires `job.routing.projectId`, plus either exactly one mapped initiative or an explicit `project.repository` for a standalone project. If enrichment fails, **do not** fall back to parsing issue text. Verify the GraphQL query against the active Linear API schema and run an end-to-end smoke test before turning on this strict requirement in production.

### Storage and failures

Successful jobs are written into:

```text
<repository>/.linear-agent/projects/<linear-project-uuid>/inbox/<delivery-id>.json
```

The bridge attempts to add `/.linear-agent/` to the repository's **local** `.git/info/exclude`, so no tracked `.gitignore` changes are required. The task JSON includes resolved route metadata. Unknown projects, ambiguous initiatives, missing repositories, and invalid scopes are written to the bridge's centralized `linear-jobs/<agent>/*.unrouted.json`, returning HTTP 422 rather than launching in an unsafe fallback directory.

The central bridge still owns job dispatch and the existing `/complete` session contract. Moving the JSON file does not itself alter a CLI's trust model or ensure a resumed conversation. Test each runtime's session behavior explicitly.

### Deployment checklist

1. Put `routing.json` in the *actual* live bridge directory, beside `agent-bridge.mjs`.
2. Verify `projectsRoot`, exact checkout folder casing, the presence of each `.git`, and project scope directories.
3. Deploy **all five Workers**, because webhook routing enrichment is new.
4. Install the updated `agent-bridge.mjs` on your Mac and restart its LaunchAgent. Check that its `RUN_AGENT_PATH`, Python environment, Trae executable and Gemini executable still point to working locations.
5. Delegate a low-risk issue. Check Worker logs for successful project/initiative enrichment, and bridge logs for the resolved repository and created inbox file. Confirm the agent opened in the intended workspace and produced a terminal Linear Agent Activity.
6. Check error cases: unmapped project, missing initiative, missing repository, invalid scope, and duplicate event.

**Do not assume that changes committed to GitHub have automatically updated the live Mac process or the deployed Cloudflare Workers.**

### Persistent ChatGPT conversation per project

For a project whose entire discussion should remain in the same conversation:

```json
{
  "chatgpt": {
    "projectUrl": "https://chatgpt.com/g/g-p-YOUR-PROJECT/c/YOUR-CONVERSATION",
    "conversationMode": "reuse-existing"
  }
}
```

The bridge validates the existing conversation URL and writes the mode into supervised Playwright handoff files. Playwright opens that conversation and asks you to confirm it before submitting a prompt; **it does not open a new chat** in `reuse-existing` mode. With `autoSend: false` the handoff is supervised. With `autoSend: true` the bridge launches the Playwright runner automatically. The conversation must remain accessible to the browser's signed-in account. Project-level files/instructions are not a substitute for a prior conversation's complete history.

### Optional automatic delivery to an existing ChatGPT conversation

`conversationMode` controls conversation identity; `autoSend` controls whether the supervised browser confirmation is bypassed. They are independent concepts:

```json
"chatgpt": {
  "projectUrl": "https://chatgpt.com/g/g-p-YOUR-PROJECT/c/YOUR-CONVERSATION",
  "conversationMode": "reuse-existing",
  "autoSend": false
}
```

Set `autoSend: true` for a project that should automatically open its **existing** conversation and submit the forwarded prompt when a ChatGPT Linear assignment is received. This starts a local Playwright handoff from the bridge's environment; the Mac must have an accessible logged-in desktop session and dedicated browser profile. Keep `false` (default) for supervised handoff. Automatic delivery is not the full Linear feedback loop: it does not read the ChatGPT response, post comments/status updates to Linear, or mark sessions complete. Concurrent Chrome sessions sharing the Playwright profile are not yet serialized, so enable this only in controlled tests. `autoSend: true` is intentionally rejected with `new-per-issue` mode to avoid accidental delivery to the wrong conversation.

### AGY quota retry routing

The runner emits the verified AGY conversation ID as soon as it appears in the stream, and the bridge persists it against the exact Linear Agent Session and delivery. Follow-up prompts resume only that session's latest verified conversation in the same workspace. AGY exhaustion then persists a two-hour retry (`AGY_RETRY_DELAY_MS`, default `7200000`) and resumes with `--conversation <id>` in that workspace. Do **not** use `agy -c` or a shared `.agents/last_session`, which may point to a different Linear issue. Without a verified ID, follow-up and retry resumption fail safely. The implementation requires live CLI verification.

## Managed coding route (ABR-17 M4)

The optional managed submission runtime selects AGY, Trae and chatgpt-cli only for approved bridge-server routes using a protected host binding. It binds the known issue, job, tenant, mapped repository/root, project, session, app, branch and base, and resolves the final head independently at finish. It refuses the Mac route rather than falling back to the old transport. The AGY Python managed entrypoint uses inherited FD 3 and disables direct Worker callbacks. No provider secret is copied into the native child launch environment. See [ABR-17 contract](../docs/ABR17_SUBMISSION_COORDINATOR.md) for M5 verification and rollback.

## ABR-135 — explicit inbox-only human review role

For a mapped project on an inbox-enabled Bridge, set only its
`codeReview` role to `{"provider":"chatgpt","conversationMode":"inbox","autoSend":false}`.
Do not supply a conversation or project URL. This role is valid only for
human code review, not the project coding agent. The existing project UUID,
repository/initiative mapping and root-contained local workspace continue
to govern scope. Other projects and legacy conversation roles are unchanged.
