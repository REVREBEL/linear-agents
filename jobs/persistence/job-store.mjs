import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

// Filesystem-backed lifecycle ledger; no external database dependency.
// mkdir is atomic for competing requests to the same delivery on one host.
export function createJobStore(root) {
  const ledger = path.join(root, "job-state");
  const pendingWrites = new Map();
  let revokeNotebookLmCapability = null;
  let revokeNotebookLmMatching = null;
  async function revokeCapabilityOrFail(id, options) {
    if (typeof revokeNotebookLmCapability !== "function") {
      throw Error("NOTEBOOKLM_CAPABILITY_REVOKER_NOT_CONFIGURED");
    }
    const revoked = await revokeNotebookLmCapability(id, options);
    if (revoked === false) {
      // A missing authority record is safe only if the relay cannot find it;
      // the ledger still records the revocation attempt for reconciliation.
      return false;
    }
    return true;
  }
  const entryPath = (key) => path.join(ledger, crypto.createHash("sha256").update(key).digest("hex"));
  async function write(entry, record) {
    const temp = path.join(entry, `state.${crypto.randomUUID()}.tmp`);
    await fs.writeFile(temp, JSON.stringify(record, null, 2), { mode: 0o600, flag: "wx" });
    await fs.rename(temp, path.join(entry, "state.json"));
  }
  async function read(entry) {
    return JSON.parse(await fs.readFile(path.join(entry, "state.json"), "utf8"));
  }
  const capabilityIdentityFields = [
    "notebooklmCapabilityId", "notebooklmCapabilityHash",
    "notebooklmCapabilityIssuedAt", "notebooklmCapabilityExpiresAt",
    "notebooklmCapabilityAgentId", "notebooklmCapabilitySessionId",
    "notebooklmCapabilityTenantId", "notebooklmCapabilityIssueId",
    "notebooklmCapabilityWorkerName",
  ];
  function assertNoCapabilityMetadataPatch(patch) {
    for (const field of [...capabilityIdentityFields,
      "notebooklmCapabilityRevokedAt", "notebooklmCapabilityRevokeReason"]) {
      if (Object.hasOwn(patch, field)) {
        throw Error("NOTEBOOKLM_CAPABILITY_METADATA_AUTHORITY_MANAGED");
      }
    }
  }
  function assertCapabilityIdentityUnchanged(current, patch) {
    if (!current.notebooklmCapabilityId) return;
    for (const field of ["agent", "agentSessionId", "organizationId", "issueId"]) {
      if (Object.hasOwn(patch, field) && patch[field] !== current[field]) {
        throw Error("NOTEBOOKLM_CAPABILITY_IDENTITY_IMMUTABLE");
      }
    }
    for (const field of capabilityIdentityFields) {
      if (Object.hasOwn(patch, field)) {
        throw Error("NOTEBOOKLM_CAPABILITY_METADATA_IMMUTABLE");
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
        let previousRecord;
        try { previousRecord = await read(entry); }
        catch (error) {
          if (revokeNotebookLmMatching && !["launching", "running"].includes(state))
            await revokeNotebookLmMatching(key, { reason: "execution_ended" });
          throw error;
        }
        assertCapabilityIdentityUnchanged(previousRecord, updates);
        assertNoCapabilityMetadataPatch(updates);
        const record = { ...previousRecord, ...updates, state, updatedAt: new Date().toISOString() };
        const ending = !["launching", "running"].includes(state);
        const requiresRevocation = ending && (revokeNotebookLmMatching || record.notebooklmCapabilityId);
        if (requiresRevocation) record.notebooklmRevocationPending = true;
        // Persist the real outcome even if the external authority is unavailable.
        await write(entry, record);
        if (requiresRevocation) {
          try {
            if (revokeNotebookLmMatching)
              await revokeNotebookLmMatching(key, { reason: "execution_ended" });
            if (record.notebooklmCapabilityId) {
              const revokedAt = new Date().toISOString();
              await revokeCapabilityOrFail(record.notebooklmCapabilityId, {
                at: Date.parse(revokedAt), reason: "execution_ended",
              });
              record.notebooklmCapabilityRevokedAt = previousRecord.notebooklmCapabilityRevokedAt || revokedAt;
            }
            record.notebooklmRevocationPending = false;
            await write(entry, record);
          } catch (error) {
            // Pending is durable. Live authorization must reject this job.
            console.warn("NotebookLM revocation pending:", error.message);
          }
        }
        return record;
      });
    },
    setNotebookLmMatchingRevoker(revoker) {
      if (typeof revoker !== "function") throw TypeError("NOTEBOOKLM_MATCHING_REVOKER_REQUIRED");
      revokeNotebookLmMatching = revoker;
    },
    setNotebookLmCapabilityRevoker(revoker) {
      if (typeof revoker !== "function") throw TypeError("NOTEBOOKLM_CAPABILITY_REVOKER_REQUIRED");
      revokeNotebookLmCapability = revoker;
    },
    // Authority-only issuance/rotation, serialized with job transitions.
    async replaceNotebookLmCapability(key, updater, { now = Date.now() } = {}) {
      if (typeof updater !== "function" || !Number.isSafeInteger(now))
        throw TypeError("INVALID_NOTEBOOKLM_CAPABILITY_ROTATION");
      return serialize(key, async () => {
        const entry = entryPath(key);
        const current = await read(entry);
        if (current.notebooklmRevocationPending || !["launching", "running"].includes(current.state))
          throw Error("NOTEBOOKLM_CAPABILITY_JOB_NOT_AUTHORIZED");
        if (current.notebooklmCapabilityId &&
            current.notebooklmCapabilityRevokedAt == null &&
            current.notebooklmCapabilityExpiresAt > now)
          throw Error("NOTEBOOKLM_CAPABILITY_ALREADY_ACTIVE");
        if (current.notebooklmCapabilityId) {
          await revokeCapabilityOrFail(current.notebooklmCapabilityId, {
            at: now, reason: "capability_rotation",
          });
        }
        const patch = await updater(Object.freeze({ ...current }));
        if (!patch || Object.keys(patch).some(field =>
            !capabilityIdentityFields.includes(field) &&
            field !== "notebooklmCapabilityRevokedAt") ||
            !capabilityIdentityFields.every(field => Object.hasOwn(patch, field)) ||
            patch.notebooklmCapabilityRevokedAt !== null ||
            patch.notebooklmCapabilityAgentId !== current.agent ||
            patch.notebooklmCapabilitySessionId !== current.agentSessionId ||
            patch.notebooklmCapabilityTenantId !== current.organizationId ||
            patch.notebooklmCapabilityIssueId !== current.issueId ||
            (current.notebooklmCapabilityWorkerName &&
             patch.notebooklmCapabilityWorkerName !== current.notebooklmCapabilityWorkerName) ||
            !/^[a-f0-9-]{36}$/.test(patch.notebooklmCapabilityId || "") ||
            patch.notebooklmCapabilityId === current.notebooklmCapabilityId ||
            !/^[a-f0-9]{64}$/.test(patch.notebooklmCapabilityHash || "") ||
            !Number.isSafeInteger(patch.notebooklmCapabilityIssuedAt) ||
            !Number.isSafeInteger(patch.notebooklmCapabilityExpiresAt) ||
            patch.notebooklmCapabilityExpiresAt <= patch.notebooklmCapabilityIssuedAt)
          throw Error("INVALID_NOTEBOOKLM_CAPABILITY_ROTATION");
        const updated = { ...current, ...patch, updatedAt: new Date().toISOString() };
        delete updated.notebooklmCapabilityRevokeReason;
        await write(entry, updated);
        return updated;
      });
    },
    async renewNotebookLmCapability(key, renew, now) {
      return serialize(key, async () => {
        const entry = entryPath(key);
        const row = await read(entry);
        if (!["launching", "running"].includes(row.state) ||
            row.notebooklmRevocationPending || row.notebooklmCapabilityRevokedAt != null ||
            !row.notebooklmCapabilityId || row.notebooklmCapabilityExpiresAt <= now) return false;
        const expiry = await renew(Object.freeze({...row}));
        if (expiry === false) return false;
        if (!Number.isSafeInteger(expiry) || expiry <= row.notebooklmCapabilityExpiresAt ||
            expiry > row.notebooklmCapabilityIssuedAt + 12 * 60 * 60_000)
          throw Error("INVALID_NOTEBOOKLM_RENEWAL");
        await write(entry, {...row, notebooklmCapabilityExpiresAt: expiry, updatedAt:new Date().toISOString()});
        return true;
      });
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
        if (!record.notebooklmCapabilityId) {
          if ((Object.hasOwn(patch, "notebooklmCapabilityRevokedAt") &&
               patch.notebooklmCapabilityRevokedAt != null) ||
              (Object.hasOwn(patch, "notebooklmCapabilityRevokeReason") &&
               patch.notebooklmCapabilityRevokeReason != null)) {
            throw Error("NOTEBOOKLM_CAPABILITY_REVOCATION_INVALID");
          }
        } else if (Object.hasOwn(patch, "notebooklmCapabilityRevokedAt")) {
          const at = Date.parse(patch.notebooklmCapabilityRevokedAt);
          if (!Number.isSafeInteger(at) || at <= 0) {
            throw Error("NOTEBOOKLM_CAPABILITY_REVOCATION_INVALID");
          }
          await revokeCapabilityOrFail(record.notebooklmCapabilityId, {
            at,
            reason: patch.notebooklmCapabilityRevokeReason || "execution_ended",
          });
        } else if (Object.hasOwn(patch, "notebooklmCapabilityRevokeReason")) {
          throw Error("NOTEBOOKLM_CAPABILITY_REVOCATION_INVALID");
        }
        const updated = { ...record, ...patch, updatedAt: new Date().toISOString() };
        await write(entryPath(key), updated);
        return updated;
      });
    },
    async reconcile() {
      if (revokeNotebookLmMatching) {
        await revokeNotebookLmMatching(null, { reason: "bridge_restarted" });
      }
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
        const active = ["received", "queued", "running", "launching"].includes(record.state);
        const revokedAt = new Date().toISOString();
        if (record.notebooklmCapabilityId) {
          // Reconcile the authority record even when an older Bridge version
          // already stamped the ledger as revoked without revoking the token.
          await revokeCapabilityOrFail(record.notebooklmCapabilityId, {
            at: Date.parse(revokedAt),
            reason: active ? "bridge_restarted" : "execution_ended",
          });
        }
        if (active) {
          // Revoke before recording interruption; a relay must fail closed
          // even if the following ledger write fails.
          await write(entry, {
            ...record, previousState: record.state, state: "interrupted",
            updatedAt: revokedAt,
            recoveryReason: "Bridge started without verified completion",
            ...(record.notebooklmCapabilityId
              ? { notebooklmCapabilityRevokedAt: record.notebooklmCapabilityRevokedAt || revokedAt }
              : {}),
          });
          interrupted++;
        } else if (record.notebooklmCapabilityId &&
                   record.notebooklmCapabilityRevokedAt == null) {
          await write(entry, {
            ...record,
            updatedAt: revokedAt,
            notebooklmCapabilityRevokedAt: revokedAt,
            notebooklmCapabilityRevokeReason: "execution_ended",
          });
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
