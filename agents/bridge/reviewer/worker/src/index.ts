import { githubAppHomePage } from "../../../../../shared/github-app-homepage";
import { DurableObject } from "cloudflare:workers";
import { issueAgentLocation, type LinearIssueLabel } from "../../../../../shared/agent-location";
import { coordinateWebhook, retryPendingWebhooks, routeWebhookToCoordinator, routeCompleteToCoordinator, onceDeliveryActivity } from "../../../../../shared/delivery-coordinator";
import { ReauthorizationRequiredError } from "../../../../../shared/oauth-errors";
import { getInstallation } from "../../../../../shared/oauth-installation";

import { serveBridgeAccessToken } from "../../../../../shared/bridge-access-token";

interface Env {
  DELIVERY_MODE?: string;
  LINEAR_DATA: KVNamespace;
  DELIVERY_COORDINATOR: DurableObjectNamespace;
  LINEAR_CLIENT_ID: string;
  LINEAR_CLIENT_SECRET: string;
  LINEAR_WEBHOOK_SECRET: string;
  LINEAR_REDIRECT_URI: string;
  LINEAR_SCOPES: string;
  BRIDGE_URL: string;
  BRIDGE_SHARED_SECRET: string;
  SERVICE_NAME: string;
  GITHUB_WEBHOOK_SECRET?: string;
  EVENT_INTELLIGENCE_MODE?: string;
  EVENT_INTELLIGENCE_INTAKE_TOKEN?: string;
}

interface LinearTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope: string | string[];
  refresh_token?: string;
}

interface LinearInstallation {
  organizationId: string;
  organizationName?: string;
  appUserId?: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope: string | string[];
  installedAt: string;
}

const LINEAR_AUTHORIZE_URL = "https://linear.app/oauth/authorize";
const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);

      // GitHub App traffic uses a dedicated hostname and webhook secret.
      // Never interpret GitHub requests as Linear OAuth or Linear webhooks.
      if (url.hostname.startsWith("github-")) {
        if (request.method === "GET" && url.pathname === "/") {
          return githubAppHomePage("chatgpt");
        }
        if (request.method === "POST" && url.pathname === "/webhook") {
          if (!env.GITHUB_WEBHOOK_SECRET) return jsonResponse({ ok: false, error: "GitHub webhook secret not configured" }, 503);
          const signature = request.headers.get("x-hub-signature-256") || "";
          const event = request.headers.get("x-github-event");
          const delivery = request.headers.get("x-github-delivery");
          if (!/^sha256=[0-9a-f]{64}$/.test(signature) || !event || !delivery) {
            return jsonResponse({ ok: false, error: "Invalid GitHub webhook headers" }, 401);
          }
          const body = await request.arrayBuffer();
          const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.GITHUB_WEBHOOK_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
          const digest = await crypto.subtle.sign("HMAC", key, body);
          const expected = new Uint8Array(digest);
          const supplied = new Uint8Array(signature.slice(7).match(/../g)!.map(part => parseInt(part, 16)));
          let mismatch = 0;
          for (let i = 0; i < expected.length; i++) mismatch |= expected[i] ^ supplied[i];
          if (mismatch !== 0) return jsonResponse({ ok: false, error: "Invalid GitHub webhook signature" }, 401);
          // Forward only the authenticated event and minimum required metadata.
          // Do not expose GitHub webhook secrets or installation credentials to the bridge.
          let payload: unknown;
          try { payload = JSON.parse(new TextDecoder().decode(body)); }
          catch { return jsonResponse({ ok: false, error: "Invalid GitHub JSON" }, 400); }
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            return jsonResponse({ ok: false, error: "Invalid GitHub event" }, 400);
          }
          if (event === "pull_request" && !["opened", "reopened", "synchronize", "ready_for_review", "closed", "converted_to_draft", "edited"].includes((payload as { action?: string }).action || "")) {
            return jsonResponse({ ok: true, ignored: true, event, delivery }, 200);
          }
          if (event === "issue_comment" && !["created", "edited"].includes((payload as { action?: string }).action || "")) {
            return jsonResponse({ ok: true, ignored: true, event, delivery }, 200);
          }
          if (event !== "pull_request" && event !== "issue_comment" && event !== "ping") {
            return jsonResponse({ ok: true, ignored: true, event }, 200);
          }
          const bridgeUrl = new URL(env.BRIDGE_URL);
          bridgeUrl.pathname = "/github/events";
          bridgeUrl.search = "";
          let upstream: Response;
          try {
            upstream = await fetch(bridgeUrl.toString(), {
              method: "POST",
              headers: { "content-type": "application/json", "authorization": `Bearer ${env.BRIDGE_SHARED_SECRET}`, "x-github-agent": "chatgpt" },
              body: JSON.stringify({ event, delivery, payload }),
              signal: AbortSignal.timeout(10000),
            });
          } catch {
            return jsonResponse({ ok: false, error: "GitHub event bridge unavailable" }, 503);
          }
          if (!upstream.ok) {
            return jsonResponse({ ok: false, error: "GitHub event bridge rejected delivery", status: upstream.status }, 503);
          }
          return jsonResponse({ ok: true, accepted: true, event, delivery }, 202);
        }
        if (url.pathname === "/oauth/callback") {
          return jsonResponse({ ok: false, error: "GitHub OAuth callback not configured; App installation tokens do not require user OAuth" }, 501);
        }
        return jsonResponse({ ok: false, error: "Not found" }, 404);
      }

      if (request.method === "GET" && url.pathname === "/") {
        return htmlResponse(homePage(url.origin, env.SERVICE_NAME));
      }

      if (request.method === "GET" && url.pathname === "/health") {
        return jsonResponse({
          ok: true,
          service: env.SERVICE_NAME || "linear-agent-worker",
        });
      }

      // Authenticated synthetic transport check. Never routes through Linear's
      // webhook handler, coordinator, job ledger, or agent dispatch.
      if (request.method === "POST" && url.pathname === "/diagnostics/probe") {
        if (!env.BRIDGE_SHARED_SECRET ||
            request.headers.get("authorization") !== `Bearer ${env.BRIDGE_SHARED_SECRET}`) {
          return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
        }
        const probeId = request.headers.get("x-bridge-probe-id");
        if (!probeId || !/^[a-f0-9-]{36}$/i.test(probeId)) {
          return jsonResponse({ ok: false, error: "Invalid probe ID" }, 400);
        }
        const bridgeUrl = new URL(env.BRIDGE_URL);
        bridgeUrl.pathname = "/diagnostics/probe";
        bridgeUrl.search = "";
        const bridgeResponse = await fetch(bridgeUrl.toString(), {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.BRIDGE_SHARED_SECRET}`,
            "x-bridge-probe-id": probeId,
            "x-bridge-worker": env.SERVICE_NAME,
          },
          signal: AbortSignal.timeout(8000),
        });
        const payload: unknown = await bridgeResponse.json().catch(() => null);
        const data = payload !== null && typeof payload === "object" && !Array.isArray(payload)
          ? payload as Record<string, unknown> : null;
        if (!bridgeResponse.ok || data?.probeId !== probeId || data?.ok !== true || data?.service !== "local-linear-agent-router") {
          return jsonResponse({ ok: false, stage: "bridge", status: bridgeResponse.status }, 502);
        }
        return jsonResponse({ ok: true, stage: "bridge", probeId, worker: env.SERVICE_NAME, bridge: data.service });
      }

      if (request.method === "POST" && url.pathname === "/bridge/access-token") {
        return serveBridgeAccessToken(request, env);
      }

      if (request.method === "GET" && url.pathname === "/install") {
        return beginOAuth(env);
      }

      if (request.method === "GET" && url.pathname === "/oauth/callback") {
        return handleOAuthCallback(request, env);
      }

      if (request.method === "POST" && url.pathname === "/webhook") {
        return routeWebhookToCoordinator(
          request,
          env.DELIVERY_COORDINATOR,
          env.SERVICE_NAME,
          (body, signature) => verifyLinearSignature(body, signature, env.LINEAR_WEBHOOK_SECRET),
        );
      }

      if (request.method === "POST" && url.pathname === "/complete") {
        return routeCompleteToCoordinator(
          request,
          env.DELIVERY_COORDINATOR,
          env.SERVICE_NAME,
          env.BRIDGE_SHARED_SECRET,
          id => env.LINEAR_DATA.get(`agent-session:${id}`),
        );
      }

      return new Response("Not found", { status: 404 });
    } catch (error) {
      console.error(error);
      return jsonResponse(
        { ok: false, error: error instanceof Error ? error.message : "Unexpected error" },
        500,
      );
    }
  },
};


// One Durable Object per Linear organization serializes webhook processing,
// OAuth refreshes from webhook traffic, and durable accepted/pending states.
// Alarms replay failed deliveries even after Linear stops retrying.
export class DeliveryCoordinator extends DurableObject<Env> {
  private tail: Promise<void> = Promise.resolve();

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task);
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/complete") {
      return this.enqueue(() => handleAgentComplete(request, this.env));
    }
    return this.enqueue(() => coordinateWebhook(
      this.ctx.storage,
      request,
      retry => handleLinearWebhook(retry, this.env, (key, work) => onceDeliveryActivity(this.ctx.storage, key, work)),
      this.env.DELIVERY_MODE,
    ));
  }

  alarm(): Promise<void> {
    return this.enqueue(() => retryPendingWebhooks(
      this.ctx.storage,
      retry => handleLinearWebhook(retry, this.env, (key, work) => onceDeliveryActivity(this.ctx.storage, key, work)),
      this.env.DELIVERY_MODE,
    ));
  }
}

async function beginOAuth(env: Env): Promise<Response> {
  requireConfig(env, [
    "LINEAR_CLIENT_ID",
    "LINEAR_REDIRECT_URI",
    "LINEAR_SCOPES",
  ]);

  const state = crypto.randomUUID() + crypto.randomUUID();
  await env.LINEAR_DATA.put(`oauth-state:${state}`, "1", {
    expirationTtl: 600,
  });

  const authorize = new URL(LINEAR_AUTHORIZE_URL);
  authorize.searchParams.set("client_id", env.LINEAR_CLIENT_ID);
  authorize.searchParams.set("redirect_uri", env.LINEAR_REDIRECT_URI);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("actor", "app");
  authorize.searchParams.set("scope", env.LINEAR_SCOPES);

  return Response.redirect(authorize.toString(), 302);
}

async function handleOAuthCallback(request: Request, env: Env): Promise<Response> {
  requireConfig(env, [
    "LINEAR_CLIENT_ID",
    "LINEAR_CLIENT_SECRET",
    "LINEAR_REDIRECT_URI",
  ]);

  const url = new URL(request.url);
  const error = url.searchParams.get("error");
  if (error) {
    return htmlResponse(
      `<h1>Linear authorization failed</h1><p>${escapeHtml(error)}</p>`,
      400,
    );
  }

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state) {
    return htmlResponse("<h1>Missing OAuth code or state.</h1>", 400);
  }

  const stateKey = `oauth-state:${state}`;
  const validState = await env.LINEAR_DATA.get(stateKey);
  if (!validState) {
    return htmlResponse("<h1>Invalid or expired OAuth state.</h1>", 400);
  }
  await env.LINEAR_DATA.delete(stateKey);

  const token = await exchangeCodeForToken(code, env);
  const identity = await linearGraphql<{
    viewer: {
      id: string;
      name?: string;
      organization: { id: string; name?: string };
    };
  }>(
    token.access_token,
    `query InstallationIdentity {
      viewer {
        id
        name
        organization {
          id
          name
        }
      }
    }`,
  );

  const organizationId = identity.viewer.organization.id;
  const installation: LinearInstallation = {
    organizationId,
    organizationName: identity.viewer.organization.name,
    appUserId: identity.viewer.id,
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: Date.now() + token.expires_in * 1000,
    scope: token.scope,
    installedAt: new Date().toISOString(),
  };

  await env.LINEAR_DATA.put(
    `installation:${organizationId}`,
    JSON.stringify(installation),
  );

  return htmlResponse(`
    <main>
      <h1>${escapeHtml(env.SERVICE_NAME)} Agent installed</h1>
      <p>Linear workspace: <strong>${escapeHtml(
    installation.organizationName || organizationId,
  )}</strong></p>
      <p>The Worker can now receive Linear agent-session webhooks and forward them to your Mac bridge.</p>
      <p>You may close this window.</p>
    </main>
  `);
}

async function handleLinearWebhook(
  request: Request,
  env: Env,
  activityOnce: (key: string, perform: () => Promise<void>) => Promise<void> = async (_key, perform) => perform(),
): Promise<Response> {
  requireConfig(env, [
    "LINEAR_WEBHOOK_SECRET",
    "BRIDGE_URL",
    "BRIDGE_SHARED_SECRET",
  ]);

  const rawBody = await request.text();
  const providedSignature = request.headers.get("linear-signature") || "";
  const valid = await verifyLinearSignature(
    rawBody,
    providedSignature,
    env.LINEAR_WEBHOOK_SECRET,
  );

  if (!valid) {
    return jsonResponse({ ok: false, error: "Invalid Linear signature" }, 401);
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
  }

  const organizationId = stringValue(payload.organizationId);
  if (!organizationId) {
    return jsonResponse(
      { ok: false, error: "Webhook payload has no organizationId" },
      400,
    );
  }

  // Use Linear's unique delivery ID for deduplication.
  // payload.webhookId identifies the webhook configuration itself and is reused
  // across different events, which can incorrectly suppress AgentSessionEvent.
  const notificationIsAppUser = payload.type === "AppUserNotification" ||
    payload.type === "Linear.AppUserNotification";
  const notificationHasExplicitPrompt = [
    getNested(payload, "promptContext"), getNested(payload, "data", "promptContext"),
    getNested(payload, "notification", "promptContext"),
    getNested(payload, "data", "notification", "promptContext"),
  ].some(value => typeof value === "string" && value.trim());
  // The coordinator already canonicalizes the delivery header to a signed
  // body hash. Apply the same rule here before the early KV duplicate check,
  // including when this handler is invoked without the coordinator.
  const isShadowNoPrompt = notificationIsAppUser &&
    !notificationHasExplicitPrompt && env.EVENT_INTELLIGENCE_MODE === "shadow";
  const signedPayloadSha256 = Array.from(new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(rawBody),
  ))).map(byte => byte.toString(16).padStart(2, "0")).join("");
  const webhookId = isShadowNoPrompt
    ? `event:${signedPayloadSha256}`
    : request.headers.get("linear-delivery") || `event:${signedPayloadSha256}`;

  const linearEvent =
    request.headers.get("linear-event") ||
    stringValue(payload.type) ||
    "unknown";

  console.log("Linear webhook received", {
    webhookId,
    linearEvent,
    organizationId,
  });

  // Authentication must succeed before a delivery can be considered handled.
  // This KV marker only denotes a successful bridge acceptance, not an attempt.
  const dedupeKey = `webhook:${organizationId}:${webhookId}`;
  let installation: LinearInstallation | null;
  try {
    installation = await getInstallation(organizationId, env);
  } catch (error) {
    if (error instanceof ReauthorizationRequiredError) {
      console.error("Linear OAuth reauthorization required", { organizationId, service: env.SERVICE_NAME });
      return jsonResponse({ ok: false, accepted: false, error: "reauthorization_required", installUrl: new URL("/install", request.url).toString() }, 503);
    }
    throw error;
  }
  if (!installation) {
    return jsonResponse(
      { ok: false, error: "No OAuth installation found for this workspace" },
      409,
    );
  }

  if (await env.LINEAR_DATA.get(dedupeKey)) {
    return jsonResponse({ ok: true, duplicate: true });
  }

  // Issue workflow completion, not agent session completion, clears local inbox.
  // Query Linear's current state rather than trusting webhook body labels.
  if (linearEvent === "Issue" && (payload.action === "update" || payload.action === "updated")) {
    const issueId = stringValue(getNested(payload, "data", "id")) ||
      stringValue(getNested(payload, "issue", "id"));
    if (issueId) {
      try {
        const result = await linearGraphql<{issue:null | {id:string;state:null | {type:string}}}>(
          installation.accessToken,
          `query InboxCleanupIssue($id:String!){issue(id:$id){id state{type}}}`,
          {id:issueId},
        );
        if (result.issue?.state?.type === "completed") {
          const callback = new URL(env.BRIDGE_URL);
          callback.pathname = "/issue-completed";
          callback.search = "";
          const cleaned = await fetch(callback.toString(), {
            method: "POST",
            headers: {
              authorization: `Bearer ${env.BRIDGE_SHARED_SECRET}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({issueId}),
          });
          if (!cleaned.ok) throw new Error(`Bridge cleanup HTTP ${cleaned.status}`);
          console.log("Completed Linear issue inbox cleanup submitted", {issueId});
        }
      } catch (error) {
        console.error("Completed issue cleanup failed", {issueId, error: String(error)});
        return jsonResponse({ok:false, error:"Issue cleanup failed; retry required"}, 503);
      }
    }
    await env.LINEAR_DATA.put(dedupeKey, "accepted", { expirationTtl: 86400 });
    return jsonResponse({ok:true, accepted:false, issueStatusProcessed:true});
  }

  const action = stringValue(payload.action);
  const isAgentFollowup = linearEvent === "AgentSessionEvent" && action === "prompted";
  const followupBody = stringValue(getNested(payload, "agentActivity", "content", "body")) ||
    stringValue(getNested(payload, "data", "agentActivity", "content", "body"));
  const promptContext = isAgentFollowup ? followupBody : extractPromptContext(payload);
  const agentSessionId = extractAgentSessionId(payload);

  // Linear expects an Agent Activity within 10 seconds for a newly created
  // Agent Session. A normal HTTP 200/202 from the webhook or local bridge is
  // not enough to mark the agent as responsive.
  if (linearEvent === "AgentSessionEvent" && (action === "create" || action === "created")) {
    if (!agentSessionId) {
      console.error("AgentSessionEvent has no agent session ID", {
        webhookId,
        action,
      });

      return jsonResponse(
        {
          ok: false,
          error: "AgentSessionEvent has no agent session ID",
          webhookId,
        },
        422,
      );
    }

    try {
      await activityOnce(`started:${webhookId}:${agentSessionId}`, () => createAgentActivity(
        installation.accessToken,
        agentSessionId,
        {
          type: "thought",
          body: "I’ve received the task and started working on it.",
        },
      ));

      console.log("Linear Agent Session acknowledged", {
        webhookId,
        agentSessionId,
      });
    } catch (error) {
      console.error("Unable to acknowledge Linear Agent Session", {
        webhookId,
        agentSessionId,
        error: error instanceof Error ? error.message : String(error),
      });

      return jsonResponse(
        {
          ok: false,
          error: "Unable to acknowledge Linear Agent Session",
          webhookId,
          agentSessionId,
        },
        502,
      );
    }
  }

  // Inbox and permission notifications may not contain an agent prompt.
  // Acknowledge them without sending malformed jobs to the local daemon.
  if (isShadowNoPrompt) {
    // The HMAC and app installation were verified above. A mutable delivery
    // header must never define this event's durable identity.
    if (env.SERVICE_NAME !== "linear-chatgpt-agent") {
      return jsonResponse({ ok: false, accepted: false, error: "Untrusted reviewer worker identity" }, 503);
    }
    // Fail before any OAuth enrichment if reviewer-only credentials are
    // missing; other coding agents' shared /jobs secret cannot substitute.
    if (!env.EVENT_INTELLIGENCE_INTAKE_TOKEN ||
        env.EVENT_INTELLIGENCE_INTAKE_TOKEN.length < 32) {
      return jsonResponse({ ok: false, accepted: false,
        error: "Reviewer intake credential is not configured" }, 503);
    }
    const issueId = extractNoPromptIssueId(payload);
    let verifiedIssue: {
      id: string; identifier: string; organizationId: string;
      projectId: string | null; stateType: string;
    } | null = null;
    if (issueId) {
      // Only the installed Linear OAuth app can attest these issue facts.
      // Do not treat the webhook's claimed issue/project/state as verified.
      try {
        const facts = await linearGraphql<{
          issue: null | {
            id: string; identifier: string;
            team: { organization: { id: string } };
            project: null | { id: string };
            state: null | { type: string };
          };
        }>(installation.accessToken,
          `query EventIntelligenceVerifiedIssue($id:String!) {
            issue(id:$id) { id identifier team { organization { id } }
              project { id } state { type } }
          }`, { id: issueId });
        if (!facts.issue || facts.issue.id !== issueId ||
            facts.issue.team?.organization?.id !== installation.organizationId ||
            !facts.issue.state?.type) {
          return jsonResponse({ ok: false, accepted: false,
            error: "Linear issue does not match installed workspace" }, 422);
        }
        verifiedIssue = {
          id: facts.issue.id, identifier: facts.issue.identifier,
          organizationId: installation.organizationId,
          projectId: facts.issue.project?.id || null,
          stateType: facts.issue.state.type,
        };
      } catch {
        return jsonResponse({ ok: false, accepted: false,
          error: "Trusted issue enrichment unavailable; retry required" }, 503);
      }
    }
    const event = {
      schemaVersion: 2, provider: "linear", eventType: "Linear.AppUserNotification",
      deliveryId: "event:" + signedPayloadSha256, signedPayloadSha256,
      workerIdentity: env.SERVICE_NAME, organizationId: installation.organizationId,
      issueId: issueId ?? null, agentSessionId: extractNoPromptAgentSessionId(payload) ?? null,
      prCandidate: parseSignedNotificationPrCandidate(payload),
      verifiedIssue, hasPromptContext: false,
    };
    const intakeUrl = new URL(env.BRIDGE_URL);
    intakeUrl.pathname = "/event-intelligence/intake";
    intakeUrl.search = "";
    let receipt: Record<string, unknown>;
    try {
      const upstream = await fetch(intakeUrl.toString(), {
        method: "POST",
        headers: { authorization: `Bearer ${env.EVENT_INTELLIGENCE_INTAKE_TOKEN}`,
          "content-type": "application/json",
          "x-bridge-worker": env.SERVICE_NAME },
        body: JSON.stringify(event), signal: AbortSignal.timeout(9000),
      });
      receipt = await upstream.json() as Record<string, unknown>;
      if (upstream.status !== 202 || receipt.ok !== true ||
          receipt.accepted !== true || receipt.durable !== true ||
          receipt.dispatchStatus !== "not_started" ||
          receipt.reviewLaunchStatus !== "not_started" ||
          typeof receipt.deliveryHash !== "string" ||
          !/^[0-9a-f]{64}$/.test(receipt.deliveryHash) ||
          !["awaiting_issue_link", "awaiting_verified_linear_issue",
            "awaiting_verified_pr_link",
            "awaiting_verified_github_evidence"].includes(String(receipt.stage))) {
        throw Error("Bridge did not confirm durable shadow intake");
      }
    } catch {
      return jsonResponse({ ok: false, accepted: false,
        error: "Durable notification intake failed; retry required" }, 503);
    }
    // KV dedupe is set only after disk fsync and verified Bridge ACK;
    // durable intake is never reported as a native review launch.
    await env.LINEAR_DATA.put(dedupeKey, "durable_intake", { expirationTtl: 86400 });
    return jsonResponse({
      ok: true, accepted: true, durable: true, forwarded: false, dispatched: false,
      intakeStage: receipt.stage, deliveryHash: receipt.deliveryHash,
      dispatchStatus: "not_started", reviewLaunchStatus: "not_started",
      webhookId, linearEvent,
    }, 202);
  }

  if (!promptContext) {
    console.log("Webhook acknowledged without forwarding", {
      webhookId,
      linearEvent,
      reason: "No promptContext found",
    });

    return jsonResponse(
      {
        ok: true,
        accepted: false,
        ignored: true,
        reason: "No promptContext found",
        linearEvent,
      },
      200,
    );
  }

  if (agentSessionId) {
    await env.LINEAR_DATA.put(
      `agent-session:${agentSessionId}`,
      installation.organizationId,
      { expirationTtl: 60 * 60 * 24 * 14 },
    );
  }

  const completionUrl = new URL(request.url);
  completionUrl.pathname = "/complete";
  completionUrl.search = "";

  // Resolve the issue from the signed event, including the nested data variant.
  // A standalone Linear project is valid; an issue with no project is not
  // routable without an explicitly configured alternative mapping.
  let routing: { projectId: string; projectName: string; initiativeIds: string[]; agentLocation?: string | null } | undefined;
  const issueId = stringValue(getNested(payload, "agentSession", "issueId")) ||
    stringValue(getNested(payload, "agentSession", "issue", "id")) ||
    stringValue(getNested(payload, "data", "agentSession", "issueId")) ||
    stringValue(getNested(payload, "data", "agentSession", "issue", "id"));
  let routingFailure = issueId ? "Linear issue has no project" : "Agent event lacks structured issueId";
  if (issueId) {
    try {
      const result = await linearGraphql<{
        issue: null | { labels?: { nodes: LinearIssueLabel[] }; identifier: string; project: null | { id: string; name: string; initiatives: { nodes: Array<{ id: string; name: string }> } } };
      }>(installation.accessToken,
        `query BridgeIssueRouting($issueId: String!) {
          issue(id: $issueId) {
            identifier
            project { id name initiatives { nodes { id name } } }
              labels { nodes { name parent { name } } }
          }
        }`, { issueId });
      if (result.issue?.project) {
        routing = {
          projectId: result.issue.project.id,
          projectName: result.issue.project.name,
          initiativeIds: result.issue.project.initiatives?.nodes?.map(item => item.id) || [],
            agentLocation: issueAgentLocation(result.issue.labels?.nodes),
        };
      } else {
        routingFailure = result.issue
          ? `Linear issue ${result.issue.identifier} has no project; assign it to a mapped Linear project`
          : `Linear issue ${issueId} not found`;
      }
    } catch (error) {
      routingFailure = `Linear issue routing lookup failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (!routing) {
    console.error("ChatGPT dispatch blocked before bridge: missing project routing", {
      webhookId, agentSessionId, issueId: issueId || null, routingFailure,
    });
    if (agentSessionId) {
      try {
        await activityOnce(`routing-error:${webhookId}:${agentSessionId}`, () => createAgentActivity(installation.accessToken, agentSessionId, {
          type: "error",
          body: routingFailure + ". No local job was dispatched.",
        }));
      } catch (error) {
        console.error("Unable to report routing failure", { agentSessionId, error: String(error) });
      }
    }
    return jsonResponse({ ok: false, accepted: false, error: routingFailure }, 422);
  }

  const bridgeJob = {
    routing,
    issueId: stringValue(getNested(payload, "agentSession", "issueId")) ||
      stringValue(getNested(payload, "agentSession", "issue", "id")) ||
      stringValue(getNested(payload, "data", "agentSession", "issueId")) ||
      stringValue(getNested(payload, "data", "agentSession", "issue", "id")),
    source: "linear",
    sessionAction: isAgentFollowup ? "prompted" : "created",
    receivedAt: new Date().toISOString(),
    organizationId: installation.organizationId,
    agentSessionId,
    completionUrl: completionUrl.toString(),
    payload: {
      data: {
        promptContext,
        agentSessionId,
        completionUrl: completionUrl.toString(),
      },
    },
  };

  // Wait for the bridge to durably accept the job before acknowledging Linear.
  // A failure returns a retryable HTTP response and does not poison deduplication.
  try {
    await forwardToMacBridge(bridgeJob, webhookId, linearEvent, env);
  } catch (error) {
    console.error("Failed to forward job to Mac bridge", { webhookId, error: String(error) });
    return jsonResponse({ ok: false, accepted: false, error: "Local bridge delivery failed; retry required" }, 503);
  }
  await env.LINEAR_DATA.put(dedupeKey, "accepted", { expirationTtl: 86400 });

  return jsonResponse(
    {
      ok: true,
      accepted: true,
      forwarded: true,
      webhookId,
      linearEvent,
    },
    200,
  );
}


async function handleAgentComplete(
  request: Request,
  env: Env,
): Promise<Response> {
  requireConfig(env, [
    "BRIDGE_SHARED_SECRET",
  ]);

  const authorization = request.headers.get("authorization") || "";
  if (authorization !== `Bearer ${env.BRIDGE_SHARED_SECRET}`) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON" }, 400);
  }

  const agentSessionId = stringValue(body.agentSessionId);
  const status = stringValue(body.status) || "completed";

  if (!agentSessionId) {
    return jsonResponse(
      { ok: false, error: "Missing agentSessionId" },
      400,
    );
  }

  const organizationId =
    stringValue(body.organizationId) ||
    (await env.LINEAR_DATA.get(`agent-session:${agentSessionId}`));

  if (!organizationId) {
    return jsonResponse(
      {
        ok: false,
        error: "No organization mapping found for agentSessionId",
        agentSessionId,
      },
      404,
    );
  }

  const installation = await getInstallation(organizationId, env);
  if (!installation) {
    return jsonResponse(
      {
        ok: false,
        error: "No OAuth installation found for this workspace",
        organizationId,
      },
      409,
    );
  }

  const activityType: AgentActivityContent["type"] =
    status === "failed" || status === "error" ? "error" : "response";

  const bodyText =
    stringValue(body.body) ||
    (activityType === "error" ? "Task failed." : "Task completed.");

  await createAgentActivity(
    installation.accessToken,
    agentSessionId,
    {
      type: activityType,
      body: bodyText,
    },
  );

  console.log("Linear Agent Session completion activity sent", {
    agentSessionId,
    organizationId,
    activityType,
  });

  return jsonResponse({
    ok: true,
    agentSessionId,
    organizationId,
    activityType,
  });
}

async function forwardToMacBridge(
  bridgeJob: Record<string, unknown>,
  webhookId: string,
  linearEvent: string,
  env: Env,
): Promise<void> {
  console.log("Forwarding Linear job to bridge", {
    webhookId,
    linearEvent,
    bridgeUrl: env.BRIDGE_URL,
  });

  const response = await fetch(env.BRIDGE_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${env.BRIDGE_SHARED_SECRET}`,
      "x-linear-webhook-id": webhookId,
    },
    body: JSON.stringify(bridgeJob),
  });

  const responseBody = await response.text();

  console.log("Bridge response received", {
    webhookId,
    linearEvent,
    status: response.status,
    body: responseBody.slice(0, 500),
  });

  if (!response.ok) {
    throw new Error(
      `Mac bridge returned ${response.status}: ${responseBody.slice(0, 500)}`,
    );
  }
}

type AgentActivityContent =
  | { type: "thought"; body: string }
  | { type: "response"; body: string }
  | { type: "error"; body: string }
  | { type: "elicitation"; body: string };

async function createAgentActivity(
  accessToken: string,
  agentSessionId: string,
  content: AgentActivityContent,
): Promise<void> {
  const result = await linearGraphql<{
    agentActivityCreate: {
      success: boolean;
    };
  }>(
    accessToken,
    `mutation AgentActivityCreate($input: AgentActivityCreateInput!) {
      agentActivityCreate(input: $input) {
        success
      }
    }`,
    {
      input: {
        agentSessionId,
        content,
      },
    },
  );

  if (!result.agentActivityCreate.success) {
    throw new Error("Linear returned success=false for agentActivityCreate");
  }
}

function extractAgentSessionId(
  payload: Record<string, unknown>,
): string | undefined {
  const candidates: unknown[] = [
    getNested(payload, "data", "id"),
    getNested(payload, "agentSession", "id"),
    getNested(payload, "data", "agentSession", "id"),
    getNested(payload, "agentSessionId"),
    getNested(payload, "data", "agentSessionId"),
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return undefined;
}

function extractNoPromptIssueId(payload: Record<string, unknown>): string | undefined {
  const possible = [
    getNested(payload, "issueId"), getNested(payload, "issue", "id"),
    getNested(payload, "notification", "issueId"),
    getNested(payload, "notification", "issue", "id"),
    getNested(payload, "data", "issueId"), getNested(payload, "data", "issue", "id"),
    getNested(payload, "data", "notification", "issueId"),
    getNested(payload, "data", "notification", "issue", "id"),
  ];
  return possible.find(value => typeof value === "string" &&
    /^[a-zA-Z0-9_-]{8,128}$/.test(value)) as string | undefined;
}
function extractNoPromptAgentSessionId(payload: Record<string, unknown>): string | undefined {
  const possible = [
    getNested(payload, "agentSession", "id"), getNested(payload, "agentSessionId"),
    getNested(payload, "data", "agentSession", "id"),
    getNested(payload, "data", "agentSessionId"),
  ];
  return possible.find(value => typeof value === "string" &&
    /^[a-zA-Z0-9_-]{8,128}$/.test(value)) as string | undefined;
}
function parseSignedNotificationPrCandidate(payload: Record<string, unknown>):
  { repository: string; number: number } | null {
  const urls = [
    getNested(payload, "notification", "url"),
    getNested(payload, "data", "notification", "url"),
    getNested(payload, "url"), getNested(payload, "data", "url"),
  ];
  for (const raw of urls) {
    if (typeof raw !== "string" || raw.length > 280) continue;
    try {
      const url = new URL(raw);
      const parts = url.pathname.split("/").filter(Boolean);
      const name = /^[a-zA-Z0-9_.-]+$/;
      if (url.protocol !== "https:" || url.hostname !== "github.com" ||
          url.username || url.password || url.search || url.hash ||
          parts.length !== 4 || !name.test(parts[0]) || !name.test(parts[1]) ||
          parts[0] === ".." || parts[1] === ".." || parts[2] !== "pull" ||
          !/^[1-9][0-9]{0,8}$/.test(parts[3])) continue;
      return { repository: parts[0] + "/" + parts[1], number: Number(parts[3]) };
    } catch { /* Opaque notification URLs are not GitHub proof. */ }
  }
  return null;
}

function extractPromptContext(payload: Record<string, unknown>): string | undefined {
  const candidates: unknown[] = [
    getNested(payload, "promptContext"),
    getNested(payload, "data", "promptContext"),
    getNested(payload, "data", "agentSession", "promptContext"),
    getNested(payload, "agentSession", "promptContext"),
    getNested(payload, "notification", "promptContext"),
    getNested(payload, "data", "notification", "promptContext"),
    getNested(payload, "data", "issue", "description"),
  ];

  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return undefined;
}

function getNested(
  value: Record<string, unknown>,
  ...keys: string[]
): unknown {
  let current: unknown = value;

  for (const key of keys) {
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current)
    ) {
      return undefined;
    }

    current = (current as Record<string, unknown>)[key];
  }

  return current;
}

async function exchangeCodeForToken(
  code: string,
  env: Env,
): Promise<LinearTokenResponse> {
  const body = new URLSearchParams({
    code,
    redirect_uri: env.LINEAR_REDIRECT_URI,
    client_id: env.LINEAR_CLIENT_ID,
    client_secret: env.LINEAR_CLIENT_SECRET,
    grant_type: "authorization_code",
  });

  const response = await fetch(LINEAR_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Linear token exchange failed (${response.status}): ${text}`);
  }

  return JSON.parse(text) as LinearTokenResponse;
}

async function linearGraphql<T>(
  accessToken: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  const response = await fetch(LINEAR_GRAPHQL_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ query, variables }),
  });

  const body = (await response.json()) as {
    data?: T;
    errors?: Array<{ message: string }>;
  };

  if (!response.ok || body.errors?.length || !body.data) {
    throw new Error(
      `Linear GraphQL request failed: ${JSON.stringify(body.errors || body)}`,
    );
  }

  return body.data;
}

async function verifyLinearSignature(
  body: string,
  suppliedHex: string,
  secret: string,
): Promise<boolean> {
  if (!suppliedHex || !/^[a-f0-9]+$/i.test(suppliedHex)) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body),
  );

  const expectedHex = [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  return timingSafeEqual(expectedHex.toLowerCase(), suppliedHex.toLowerCase());
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

function requireConfig(env: Env, keys: Array<keyof Env>): void {
  const missing = keys.filter((key) => !env[key]);
  if (missing.length) {
    throw new Error(`Missing Worker configuration: ${missing.join(", ")}`);
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(
    `<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width,initial-scale=1" />
          <title>Linear Agent</title>
          <style>
            body { font: 16px/1.5 system-ui, sans-serif; max-width: 720px; margin: 64px auto; padding: 0 24px; }
            a { color: inherit; }
            code { background: #f3f3f3; padding: 2px 5px; border-radius: 4px; }
          </style>
        </head>
        <body>${body}</body>
      </html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    },
  );
}

function homePage(origin: string, serviceName: string): string {
  return `
    <main>
      <h1>Linear → ${escapeHtml(serviceName)} Bridge</h1>
      <p>The Worker is running.</p>
      <p><a href="${escapeHtml(origin)}/install">Install the Linear app</a></p>
      <p>Health check: <code>${escapeHtml(origin)}/health</code></p>
      <p>Linear webhook: <code>${escapeHtml(origin)}/webhook</code></p>
      <p>Completion webhook: <code>${escapeHtml(origin)}/complete</code></p>
      <p>OAuth callback: <code>${escapeHtml(origin)}/oauth/callback</code></p>
    </main>
  `;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#039;",
      })[character] || character,
  );
}
