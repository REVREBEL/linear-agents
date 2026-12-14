import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

// Filesystem-backed lifecycle ledger; no external database dependency.
// mkdir is atomic for competing requests to the same delivery on one host.
export function createJobStore(root) {
  const ledger = path.join(root, "job-state");
  const pendingWrites = new Map();
  let revokeNotebookLmCapability = async () => {};
  const entryPath = (key) => path.join(ledger, crypto.createHash("sha256").update(key).digest("hex"));
  async function write(entry, record) {
    const temp = path.join(entry, `state.${crypto.randomUUID()}.tmp`);
    await fs.writeFile(temp, JSON.stringify(record, null, 2), { mode: 0o600, flag: "wx" });
    await fs.rename(temp, path.join(entry, "state.json"));
  }
  async function read(entry) {
    return JSON.parse(await fs.readFile(path.join(entry, "state.json"), "utf8"));
  }
  function assertCapabilityIdentityUnchanged(current, patch) {
    if (!current.notebooklmCapabilityId) return;
    for (const field of ["agent", "agentSessionId", "organizationId", "issueId"]) {
      if (Object.hasOwn(patch, field) && patch[field] !== current[field]) {
        throw Error("NOTEBOOKLM_CAPABILITY_IDENTITY_IMMUTABLE");
      }
    }
  }
  async function serialize(key, task) {
    const previous = pendingWrites.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    pendingWrites.set(key, current);
    try { return await current; } finally {
      if (pendingWrites.get(key) === current) pendingWrites.delete(key);
    }
  }
  return {
    async claim(key, metadata) {
      await fs.mkdir(ledger, { recursive: true, mode: 0o700 });
      const entry = entryPath(key);
      try {
        await fs.mkdir(entry, { mode: 0o700 });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        // A crash between mkdir and state write is still a claimed delivery.
        let record = null;
        try { record = await read(entry); } catch (readError) {
          if (readError.code !== "ENOENT") throw readError;
        }
        return { created: false, record };
      }
      const record = { key, ...metadata, state: "received", attempts: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      await write(entry, record);
      return { created: true, record };
    },
    async transition(key, state, updates = {}) {
      // Serialize transitions and metadata patches per delivery. Capabilities
      // are revoked automatically whenever execution leaves an active state.
      return serialize(key, async () => {
        const entry = entryPath(key);
        const previousRecord = await read(entry);
        assertCapabilityIdentityUnchanged(previousRecord, updates);
        const record = { ...previousRecord, ...updates, state, updatedAt: new Date().toISOString() };
        if (!["launching", "running"].includes(state) &&
            record.notebooklmCapabilityId &&
            record.notebooklmCapabilityRevokedAt == null) {
          const revokedAt = new Date().toISOString();
          await revokeNotebookLmCapability(record.notebooklmCapabilityId, {
            at: Date.parse(revokedAt), reason: "execution_ended",
          });
          record.notebooklmCapabilityRevokedAt = revokedAt;
        }
        await write(entry, record);
        return record;
      });
    },
    setNotebookLmCapabilityRevoker(revoker) {
      if (typeof revoker !== "function") throw TypeError("NOTEBOOKLM_CAPABILITY_REVOKER_REQUIRED");
      revokeNotebookLmCapability = revoker;
    },
    async update(key, updater) {
      if (typeof updater !== "function") throw TypeError("JOB_LEDGER_UPDATER_REQUIRED");
      return serialize(key, async () => {
        const record = await read(entryPath(key));
        const patch = await updater(Object.freeze({ ...record }));
        if (!patch || typeof patch !== "object" || Array.isArray(patch) ||
            Object.hasOwn(patch, "state") || Object.hasOwn(patch, "key")) {
          throw TypeError("INVALID_JOB_LEDGER_PATCH");
        }
        assertCapabilityIdentityUnchanged(record, patch);
        const updated = { ...record, ...patch, updatedAt: new Date().toISOString() };
        await write(entryPath(key), updated);
        return updated;
      });
    },
    async reconcile() {
      await fs.mkdir(ledger, { recursive: true, mode: 0o700 });
      const entries = await fs.readdir(ledger, { withFileTypes: true });
      let interrupted = 0;
      for (const item of entries) {
        if (!item.isDirectory()) continue;
        const entry = path.join(ledger, item.name);
        let record;
        try { record = await read(entry); } catch (error) {
          console.error(`Unrecoverable job ledger entry ${item.name}: ${error.message}`);
          continue;
        }
        if (["received", "queued", "running", "launching"].includes(record.state)) {
          // Revoke before recording interruption; a relay must fail closed
          // even if the following ledger write fails.
          const revokedAt = new Date().toISOString();
          if (record.notebooklmCapabilityId && record.notebooklmCapabilityRevokedAt == null) {
            await revokeNotebookLmCapability(record.notebooklmCapabilityId, {
              at: Date.parse(revokedAt), reason: "bridge_restarted",
            });
          }
          await write(entry, {
            ...record, previousState: record.state, state: "interrupted",
            updatedAt: revokedAt,
            recoveryReason: "Bridge started without verified completion",
            ...(record.notebooklmCapabilityId && record.notebooklmCapabilityRevokedAt == null
              ? { notebooklmCapabilityRevokedAt: revokedAt } : {}),
          });
          interrupted++;
        }
      }
      return interrupted;
    },
    async findByState(state) {
      await fs.mkdir(ledger, { recursive: true, mode: 0o700 });
      const entries = await fs.readdir(ledger, { withFileTypes: true });
      const records = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        try {
          const record = await read(path.join(ledger, entry.name));
          if (record.state === state) records.push(record);
        } catch (error) {
          if (error.code !== "ENOENT") console.warn("Unreadable job ledger entry:", error.message);
        }
      }
      return records;
    },
    async findByIssueId(issueId) {
      const entries = await fs.readdir(ledger, { withFileTypes: true });
      const records = [];
      for (const item of entries) {
        if (!item.isDirectory()) continue;
        try {
          const record = await read(path.join(ledger, item.name));
          if (record.issueId === issueId) records.push(record);
        } catch (error) {
          if (error.code !== "ENOENT") console.warn("Unreadable ledger entry:", error.message);
        }
      }
      return records;
    },
    async findBySessionId(sessionId) {
      const entries = await fs.readdir(ledger, { withFileTypes: true });
      for (const item of entries) {
        if (!item.isDirectory()) continue;
        try {
          const record = await read(path.join(ledger, item.name));
          if (record.agentSessionId === sessionId) return record;
        } catch (error) {
          if (error.code !== "ENOENT") console.warn("Unreadable ledger entry:", error.message);
        }
      }
      return null;
    },
    async findLatestOpenCodeSessionBySessionId(sessionId, excludeKey = null, workspace = null) {
      if (!sessionId) return null;
      const entries = await fs.readdir(ledger, { withFileTypes: true });
      const matches = [];
      for (const item of entries) {
        if (!item.isDirectory()) continue;
        try {
          const record = await read(path.join(ledger, item.name));
          if (record.agent === "chatgpt-cli" && record.key !== excludeKey &&
              record.agentSessionId === sessionId && record.opencodeSessionId &&
              (!workspace || workspace === record.workspace)) matches.push(record);
        } catch (error) {
          if (error.code !== "ENOENT") console.warn("Unreadable ledger entry:", error.message);
        }
      }
      matches.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return matches[0] || null;
    },
    async findLatestConversationBySessionId(sessionId, excludeKey = null, workspace = null) {
      const entries = await fs.readdir(ledger, { withFileTypes: true });
      const matches = [];
      for (const item of entries) {
        if (!item.isDirectory()) continue;
        try {
          const record = await read(path.join(ledger, item.name));
          if (record.key !== excludeKey && record.agent === "antigravity" && record.agentSessionId === sessionId && record.conversationId && (!workspace || record.workspace === workspace)) {
            matches.push(record);
          }
        } catch (error) {
          if (error.code !== "ENOENT") console.warn("Unreadable ledger entry:", error.message);
        }
      }
      matches.sort((left, right) => String(right.conversationVerifiedAt || right.updatedAt).localeCompare(String(left.conversationVerifiedAt || left.updatedAt)));
      return matches[0] || null;
    },
    // Explicit cross-session recovery: only reuse verified, finished AGY conversations
    // associated with the same Linear issue and exact resolved workspace.
    async findLatestCompletedConversationByIssueId(issueId, sessionId, workspace, excludeKey = null) {
      if (!issueId || !sessionId || !workspace) return null;
      await fs.mkdir(ledger, { recursive: true, mode: 0o700 });
      const entries = await fs.readdir(ledger, { withFileTypes: true });
      const matches = [];
      for (const item of entries) {
        if (!item.isDirectory()) continue;
        try {
          const record = await read(path.join(ledger, item.name));
          if (record.key !== excludeKey && record.agent === "antigravity" &&
              record.issueId === issueId && record.agentSessionId &&
              record.agentSessionId !== sessionId && record.workspace === workspace &&
              record.state === "completed" && record.conversationId &&
              record.conversationVerifiedAt) {
            matches.push(record);
          }
        } catch (error) {
          if (error.code !== "ENOENT") console.warn("Unreadable ledger entry:", error.message);
        }
      }
      matches.sort((a, b) => String(b.conversationVerifiedAt).localeCompare(String(a.conversationVerifiedAt)));
      return matches[0] || null;
    },
    async get(key) { return read(entryPath(key)); },
  };
}
