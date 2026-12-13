import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { coordinateJobAdmission } from "../jobs/job-admission-coordinator.mjs";
import { preflightLinearJob } from "../jobs/admission/job-preflight.mjs";

function fixture(overrides = {}) {
  const steps = [];
  const identity = { safeJobId: "safe-id", deliveryId: "raw/id", jobKey: "trae:raw/id" };
  const route = { ok: true, executionHost: "linux", repositoryRoot: "/repo" };
  const credential = { accessToken: "test-token" };
  const claimed = { created: true, record: { key: identity.jobKey, agent: "trae", state: "received" } };
  const args = {
    headers: { "x-linear-webhook-id": "raw/id" },
    rawBody: '{"task":"hello"}', job: { task: "hello" },
    host: "trae.example.test", agent: "trae", sharedSecret: "secret",
    resolveJobRoute: async () => route,
    syncLinearCredential: async () => credential,
    checkOpenCodeReady: async () => true,
    agentJobDirs: { trae: "/private/jobs/trae" },
    jobStore: {
      claim: async (...params) => { steps.push(["claim", ...params]); return claimed; },
    },
    identifyDelivery: options => { steps.push(["identity", options]); return identity; },
    preflight: async options => {
      steps.push(["preflight", options]);
      return { route, credential, rejection: null };
    },
    duplicateResponseFor: (...params) => {
      steps.push(["duplicate", ...params]);
      return null;
    },
    recoverableUnrouted: params => {
      steps.push(["recovery-check", params]);
      return false;
    },
    handleUnrouted: async options => {
      steps.push(["unrouted", options]);
      return null;
    },
    ...overrides,
  };
  return { args, steps, identity, route, credential, claimed };
}

test("success performs identity, preflight, durable claim and duplicate check in order", async () => {
  const f = fixture();
  const result = await coordinateJobAdmission(f.args);
  assert.deepEqual(f.steps.map(step => step[0]),
    ["identity", "preflight", "claim", "recovery-check", "duplicate", "unrouted"]);
  assert.deepEqual(f.steps[2], ["claim", f.identity.jobKey, {
    agent: "trae", deliveryId: "raw/id", jobId: "safe-id",
  }]);
  assert.deepEqual(result, { delivery: {
    ...f.identity, agent: "trae", route: f.route, credential: f.credential,
  } });
  assert.equal(f.steps[1][1].sharedSecret, "secret");
  assert.equal(f.steps[5][1].jobStore, f.args.jobStore);
});

test("preflight rejection never claims a delivery", async () => {
  const f = fixture({ preflight: async () => ({
    route: null, credential: null,
    rejection: { status: 503, body: { ok: false, accepted: false, error: "credentials offline" } },
  }) });
  const result = await coordinateJobAdmission(f.args);
  assert.deepEqual(result, { response: {
    status: 503, body: { ok: false, accepted: false, error: "credentials offline" },
  } });
  assert.deepEqual(f.steps.map(s => s[0]), ["identity"]);
});

test("preflight exception also leaves delivery unclaimed", async () => {
  const f = fixture({ preflight: async () => { throw Error("credential network failure"); } });
  await assert.rejects(coordinateJobAdmission(f.args), /credential network failure/);
  assert.deepEqual(f.steps.map(s => s[0]), ["identity"]);
});

test("duplicate active delivery claims before checking recovery and returns the existing 202", async () => {
  const f = fixture();
  const record = { key: f.identity.jobKey, state: "running", jobId: "old-id", agent: "trae" };
  f.args.jobStore = { claim: async (...args) => {
    f.steps.push(["claim", ...args]);
    return { created: false, record };
  } };
  f.args.recoverableUnrouted = args => {
    f.steps.push(["recovery-check", args]);
    return false;
  };
  f.args.duplicateResponseFor = (...args) => {
    f.steps.push(["duplicate", ...args]);
    return { status: 202, body: {
      ok: true, accepted: true, duplicate: true,
      jobId: "old-id", state: "running", host: "trae.example.test",
    } };
  };
  const result = await coordinateJobAdmission(f.args);
  assert.equal(result.response.status, 202);
  assert.equal(result.response.body.jobId, "old-id");
  assert.deepEqual(f.steps.map(s => s[0]),
    ["identity", "preflight", "claim", "recovery-check", "duplicate"]);
  assert.deepEqual(f.steps[2].slice(1), [f.identity.jobKey, {
    agent: "trae", deliveryId: "raw/id", jobId: "safe-id",
  }]);
  assert.equal(f.steps[3][1].claimed.record, record);
  assert.equal(f.steps[4][1].record, record);
});
test("unaccepted duplicate claims before checking recovery and returns 503 without dispatch", async () => {
  const f = fixture();
  const record = { key: f.identity.jobKey, agent: "trae", state: "failed" };
  f.args.jobStore = { claim: async (...args) => {
    f.steps.push(["claim", ...args]);
    return { created: false, record };
  } };
  f.args.recoverableUnrouted = args => {
    f.steps.push(["recovery-check", args]);
    return false;
  };
  f.args.duplicateResponseFor = (...args) => {
    f.steps.push(["duplicate", ...args]);
    return { status: 503, body: { ok: false, accepted: false, duplicate: true } };
  };
  const result = await coordinateJobAdmission(f.args);
  assert.deepEqual(result.response, { status: 503, body: {
    ok: false, accepted: false, duplicate: true,
  } });
  assert.deepEqual(f.steps.map(s => s[0]),
    ["identity", "preflight", "claim", "recovery-check", "duplicate"]);
  assert.deepEqual(f.steps[2].slice(1), [f.identity.jobKey, {
    agent: "trae", deliveryId: "raw/id", jobId: "safe-id",
  }]);
  assert.equal(f.steps[3][1].claimed.record, record);
  assert.equal(f.steps[4][1].record, record);
});
test("recovered received-only unrouted claim persists only after claim and skips duplicate guard", async () => {
  const f = fixture();
  const route = { ok: false, error: "No routing" };
  const record = {
    key: f.identity.jobKey, agent: "trae",
    state: "interrupted", previousState: "received",
  };
  f.args.preflight = async options => {
    f.steps.push(["preflight", options]);
    return { route, credential: null, rejection: null };
  };
  f.args.jobStore = { claim: async (...args) => {
    f.steps.push(["claim", ...args]);
    return { created: false, record };
  } };
  f.args.recoverableUnrouted = options => {
    f.steps.push(["recovery-check", options]);
    return options.claimed.record === record && options.route === route;
  };
  f.args.duplicateResponseFor = () => { throw Error("recoverable job must not hit duplicate check"); };
  f.args.handleUnrouted = async options => {
    f.steps.push(["unrouted", options]);
    return { status: 422, body: { ok: false, accepted: false, error: "No routing" } };
  };
  const result = await coordinateJobAdmission(f.args);
  assert.deepEqual(result.response, { status: 422, body: {
    ok: false, accepted: false, error: "No routing",
  } });
  assert.deepEqual(f.steps.map(s => s[0]),
    ["identity", "preflight", "claim", "recovery-check", "unrouted"]);
  assert.deepEqual(f.steps[2].slice(1), [f.identity.jobKey, {
    agent: "trae", deliveryId: "raw/id", jobId: "safe-id",
  }]);
  assert.equal(f.steps[3][1].claimed.record, record);
  assert.equal(f.steps[3][1].route, route);
  assert.equal(f.steps[4][1].route, route);
  assert.equal(f.steps[4][1].jobStore, f.args.jobStore);
  assert.equal(f.steps[4][1].jobKey, f.identity.jobKey);
});
test("ledger failure propagates; no job receives a success acknowledgment", async () => {
  const f = fixture({ jobStore: { claim: async () => { throw Error("ledger disk error"); } } });
  await assert.rejects(coordinateJobAdmission(f.args), /ledger disk error/);
  assert.deepEqual(f.steps.map(s => s[0]), ["identity", "preflight"]);
});

test("unrouted persistence error propagates without accepting the job", async () => {
  const f = fixture({ handleUnrouted: async () => { throw Error("cannot write pending task"); } });
  await assert.rejects(coordinateJobAdmission(f.args), /cannot write pending task/);
  assert.deepEqual(f.steps.map(s => s[0]), ["identity", "preflight", "claim", "recovery-check", "duplicate"]);
});

test("bridge keeps authentication and body parsing before coordinator, dispatch after it", async () => {
  const src = await fs.readFile(new URL("../bridge/server/agent-bridge-runtime.mjs", import.meta.url), "utf8");
  const auth = src.indexOf('if (request.headers.authorization !== `Bearer ${SHARED_SECRET}`)');
  const parse = src.indexOf("const job = JSON.parse(rawBody);", auth);
  const coordinator = src.indexOf("await coordinateJobAdmission({", parse);
  const resultCheck = src.indexOf("if (admission.response)", coordinator);
  const dispatch = src.indexOf('if (route.executionHost === "macos")', resultCheck);
  assert.ok(auth >= 0 && auth < parse && parse < coordinator && coordinator < resultCheck && resultCheck < dispatch);
  assert.match(src, /const \{ safeJobId, jobKey, route, credential \} = admission\.delivery;/);
  assert.match(src, /const server = http\.createServer\(async \(request, response\) => \{/);
  assert.match(src, /server\.listen\(PORT, HOST,/);
});


test("Mock Agent preflight rejects completion URLs outside the exact Worker callback", async () => {
  const route = { ok: true, executionHost: "bridge-server", repositoryRoot: "/opt/workspaces/linear-agents" };
  const invalidUrls = [
    undefined,
    "not-a-url",
    "http://linear-mock.revrebel.io/complete",
    "https://attacker.example/complete",
    "https://linear-mock.revrebel.io/wrong",
    "https://linear-mock.revrebel.io/complete?next=https://attacker.example",
    "https://linear-mock.revrebel.io/complete#fragment",
    "https://user:pass@linear-mock.revrebel.io/complete",
  ];
  for (const completionUrl of invalidUrls) {
    let syncCalls = 0;
    const result = await preflightLinearJob({
      job: { organizationId: "org-test", completionUrl },
      agent: "mock",
      sharedSecret: "bridge-test-secret",
      resolveJobRoute: async () => route,
      syncLinearCredential: async () => { syncCalls += 1; return {}; },
      checkOpenCodeReady: async () => {},
    });
    assert.equal(result.rejection?.status, 422, String(completionUrl));
    assert.equal(syncCalls, 0, String(completionUrl));
  }
});

test("Mock Agent preflight uses Worker OAuth and skips repository credential persistence", async () => {
  let syncCalls = 0;
  const route = { ok: true, executionHost: "bridge-server", repositoryRoot: "/opt/workspaces/linear-agents" };
  const result = await preflightLinearJob({
    job: { organizationId: "org-test", completionUrl: "https://linear-mock.revrebel.io/complete" },
    agent: "mock",
    sharedSecret: "bridge-test-secret",
    resolveJobRoute: async () => route,
    syncLinearCredential: async () => {
      syncCalls += 1;
      throw new Error("Mock Agent must not persist a repository token");
    },
    checkOpenCodeReady: async () => {},
  });
  assert.equal(syncCalls, 0);
  assert.equal(result.route, route);
  assert.equal(result.credential, null);
  assert.equal(result.rejection, null);
});
