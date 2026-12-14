import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createJobStore } from "./job-store.mjs";

test("claims each delivery only once, including across store instances", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  const first = await store.claim("gemini:delivery-1", { agent: "gemini" });
  assert.equal(first.created, true);
  const second = await createJobStore(root).claim("gemini:delivery-1", { agent: "gemini" });
  assert.equal(second.created, false);
  assert.equal(second.record.state, "received");
  assert.equal((await store.claim("trae:delivery-1", { agent: "trae" })).created, true);
});

test("serialized transitions preserve the latest process state", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  await store.claim("antigravity:42", {});
  await Promise.all([
    store.transition("antigravity:42", "running", { pid: 123 }),
    store.transition("antigravity:42", "completed", { exitCode: 0 }),
  ]);
  const final = await store.get("antigravity:42");
  assert.equal(final.state, "completed");
  assert.equal(final.pid, 123);
});

test("startup reconciliation flags ambiguous work without re-executing it", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  await store.claim("gemini:active", {});
  await store.transition("gemini:active", "running");
  await store.claim("gemini:done", {});
  await store.transition("gemini:done", "completed");
  await store.claim("chatgpt:external", {});
  await store.transition("chatgpt:external", "awaiting_external");
  assert.equal(await createJobStore(root).reconcile(), 1);
  assert.equal((await store.get("gemini:active")).state, "interrupted");
  assert.equal((await store.get("gemini:done")).state, "completed");
  assert.equal((await store.get("chatgpt:external")).state, "awaiting_external");
});

test("conversation lookup resumes only the latest exact Linear session", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  await store.claim("antigravity:older", { agent: "antigravity", workspace: "/repo", agentSessionId: "session-1" });
  await store.transition("antigravity:older", "completed", { conversationId: "conversation-old" });
  await store.claim("antigravity:newer", { agent: "antigravity", workspace: "/repo", agentSessionId: "session-1" });
  await store.transition("antigravity:newer", "running", { conversationId: "conversation-new" });
  await store.claim("antigravity:other", { agent: "antigravity", workspace: "/repo", agentSessionId: "session-2" });
  await store.transition("antigravity:other", "running", { conversationId: "conversation-other" });

  assert.equal(
    (await store.findLatestConversationBySessionId("session-1", "antigravity:newer", "/repo")).conversationId,
    "conversation-old",
  );
  assert.equal(await store.findLatestConversationBySessionId("missing"), null);
});

test("workspace and verified timestamp scope conversation reuse", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  await store.claim("antigravity:first", { agent: "antigravity", workspace: "/one", agentSessionId: "s" });
  await store.transition("antigravity:first", "running", { conversationId: "conversation-one", conversationVerifiedAt: "2026-01-02T00:00:00Z" });
  await store.claim("antigravity:second", { agent: "antigravity", workspace: "/two", agentSessionId: "s" });
  await store.transition("antigravity:second", "running", { conversationId: "conversation-two", conversationVerifiedAt: "2026-01-03T00:00:00Z" });
  assert.equal((await store.findLatestConversationBySessionId("s", null, "/one")).conversationId, "conversation-one");
  assert.equal((await store.findLatestConversationBySessionId("s", null, "/other")), null);
});

test("issue recovery requires same issue and workspace, different session, verified completed AGY", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-issue-recovery-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  const add = async (key, fields, state = "completed") => {
    await store.claim(key, { agent: "antigravity", issueId: "issue-1", workspace: "/repo", agentSessionId: key, ...fields });
    await store.transition(key, state, { conversationId: key, conversationVerifiedAt: "2026-11-01T00:00:00Z" });
  };
  await add("session-old", {});
  await add("session-active", {}, "running");
  await add("session-other-issue", { issueId: "issue-2" });
  await add("session-other-workspace", { workspace: "/other" });
  await add("session-unverified", {});
  await store.transition("session-unverified", "completed", { conversationVerifiedAt: null });
  const found = await store.findLatestCompletedConversationByIssueId("issue-1", "new-session", "/repo");
  assert.equal(found.key, "session-old");
  assert.equal(await store.findLatestCompletedConversationByIssueId("issue-1", "session-old", "/repo"), null);
  assert.equal(await store.findLatestCompletedConversationByIssueId("issue-1", "new-session", "/unknown"), null);
  assert.equal(await store.findLatestCompletedConversationByIssueId(null, "new-session", "/repo"), null);
});


test("terminal transitions persist the outcome and pending revocation when authority is unavailable", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-capability-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  await store.claim("gemini:capability", { agent: "gemini" });
  await store.transition("gemini:capability", "running", {
    agentSessionId: "11111111-1111-4111-8111-111111111111",
    organizationId: "22222222-2222-4222-8222-222222222222",
    issueId: "ABR-132",
  });
  await store.update("gemini:capability", () => ({
    notebooklmCapabilityId: "33333333-3333-4333-8333-333333333333",
  }));
  await store.transition("gemini:capability", "completed");
  const record = await store.get("gemini:capability");
  assert.equal(record.state, "completed");
  assert.equal(record.notebooklmRevocationPending, true);
  assert.equal(record.notebooklmCapabilityRevokedAt, undefined);
});

test("terminal transition cannot be forged as already revoked or strip the capability ID", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-capability-forgery-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  await store.claim("gemini:capability", { agent: "gemini" });
  await store.transition("gemini:capability", "running", {
    agentSessionId: "11111111-1111-4111-8111-111111111111",
    organizationId: "22222222-2222-4222-8222-222222222222",
    issueId: "ABR-132",
  });
  await store.update("gemini:capability", () => ({
    notebooklmCapabilityId: "33333333-3333-4333-8333-333333333333",
  }));
  let revocations = 0;
  store.setNotebookLmCapabilityRevoker(async () => { revocations++; return true; });
  await assert.rejects(() => store.transition("gemini:capability", "completed", {
    notebooklmCapabilityRevokedAt: new Date().toISOString(),
  }), /NOTEBOOKLM_CAPABILITY_METADATA_AUTHORITY_MANAGED/);
  await assert.rejects(() => store.transition("gemini:capability", "completed", {
    notebooklmCapabilityId: undefined,
  }), /NOTEBOOKLM_CAPABILITY_METADATA_IMMUTABLE/);
  assert.equal(revocations, 0);
  assert.equal((await store.get("gemini:capability")).state, "running");
  await store.transition("gemini:capability", "completed");
  assert.equal(revocations, 1);
  assert.ok((await store.get("gemini:capability")).notebooklmCapabilityRevokedAt);
});

test("job metadata updates cannot change capability identity or stamp revocation without the authority", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-capability-update-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  await store.claim("gemini:capability", { agent: "gemini" });
  await store.transition("gemini:capability", "running", {
    agentSessionId: "11111111-1111-4111-8111-111111111111",
    organizationId: "22222222-2222-4222-8222-222222222222",
    issueId: "ABR-132",
  });
  await store.update("gemini:capability", () => ({
    notebooklmCapabilityId: "33333333-3333-4333-8333-333333333333",
    notebooklmCapabilityHash: "a".repeat(64),
  }));
  await assert.rejects(() => store.update("gemini:capability", () => ({
    notebooklmCapabilityHash: "b".repeat(64),
  })), /NOTEBOOKLM_CAPABILITY_METADATA_IMMUTABLE/);
  await assert.rejects(() => store.update("gemini:capability", () => ({
    notebooklmCapabilityRevokedAt: new Date().toISOString(),
  })), /NOTEBOOKLM_CAPABILITY_REVOKER_NOT_CONFIGURED/);
  assert.equal((await store.get("gemini:capability")).notebooklmCapabilityRevokedAt, undefined);
});

test("startup reconciliation fails closed instead of marking a capability revoked without authority", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-capability-reconcile-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  await store.claim("gemini:capability", { agent: "gemini" });
  await store.transition("gemini:capability", "running", {
    agentSessionId: "11111111-1111-4111-8111-111111111111",
    organizationId: "22222222-2222-4222-8222-222222222222",
    issueId: "ABR-132",
  });
  await store.update("gemini:capability", () => ({
    notebooklmCapabilityId: "33333333-3333-4333-8333-333333333333",
  }));
  await assert.rejects(() => store.reconcile(), /NOTEBOOKLM_CAPABILITY_REVOKER_NOT_CONFIGURED/);
  const record = await store.get("gemini:capability");
  assert.equal(record.state, "running");
  assert.equal(record.notebooklmCapabilityRevokedAt, undefined);
});

test("authority revocation runs even when ledger metadata is absent or deleted", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "linear-ledger-independent-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const store = createJobStore(root);
  const calls = [];
  store.setNotebookLmMatchingRevoker(async (key, options) => calls.push([key, options.reason]));
  await store.claim("agent:one", {});
  await store.transition("agent:one", "running");
  assert.deepEqual(calls, []);
  await store.transition("agent:one", "completed");
  await fs.rm(path.join(root, "job-state"), { recursive: true });
  await assert.rejects(() => store.transition("agent:missing", "failed"), { code: "ENOENT" });
  await store.reconcile();
  assert.deepEqual(calls, [
    ["agent:one", "execution_ended"],
    ["agent:missing", "execution_ended"],
    [null, "bridge_restarted"],
  ]);
});
