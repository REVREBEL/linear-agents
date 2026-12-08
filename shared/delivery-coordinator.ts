// Durable per-organization webhook acceptance and replay state.
// This helper is shared by all agent Workers; the hosting Worker owns the
// Durable Object class, its env, and the verified webhook dispatcher.
type StoredRequest = {
  url: string;
  body: string;
  headers: Record<string, string>;
  attempts: number;
  nextAttemptAt: number;
  createdAt?: number;
};
type StorageLike = DurableObjectStorage;

const PREFIX = "pending:";
const ACCEPTED = "accepted:";
const DEAD = "dead:";
const MAX_ATTEMPTS = 5;
const MAX_AGE_MS = 30 * 60_000;
const BATCH_SIZE = 30;
const CIRCUIT_MS = 60_000;
const CIRCUIT = "delivery:circuit-until";
function active(mode: string): boolean { return mode === "active"; }
function expiresAt(item: StoredRequest): number {
  // Legacy records have no reliable creation time: signed timestamp is authoritative.
  try {
    const timestamp = item.createdAt ?? JSON.parse(item.body).webhookTimestamp;
    return Number.isSafeInteger(timestamp) ? timestamp + MAX_AGE_MS : 0;
  } catch { return 0; }
}
async function archive(storage: StorageLike, key: string, item: StoredRequest, reason: string): Promise<void> {
  await storage.put(DEAD + key, { ...item, reason, archivedAt: Date.now() });
  await storage.delete(PREFIX + key);
}
async function pendingRecords(storage: StorageLike): Promise<[string, StoredRequest][]> {
  const result: [string, StoredRequest][] = [];
  let startAfter: string | undefined;
  for (;;) {
    const page = await storage.list<StoredRequest>({ prefix: PREFIX, limit: 100, ...(startAfter ? { startAfter } : {}) });
    result.push(...page);
    if (page.size < 100) return result;
    startAfter = [...page.keys()].at(-1);
  }
}
export const WEBHOOK_FRESHNESS_WINDOW_MS = 60_000;

export function validateWebhookFreshness(payload: Record<string, unknown>, header: string | null, now = Date.now()): boolean {
  // The JSON body is HMAC-signed; the HTTP timestamp header is not.
  const signed = payload.webhookTimestamp;
  if (typeof signed !== "number" || !Number.isSafeInteger(signed) || signed <= 0) return false;
  if (header !== null) {
    if (!/^\d{13}$/.test(header) || Number(header) !== signed) return false;
  }
  return Math.abs(now - signed) <= WEBHOOK_FRESHNESS_WINDOW_MS;
}


async function deliveryKey(request: Request): Promise<string> {
  // An unsigned delivery header must never define replay identity.
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(await request.clone().text()));
  return Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("");
}

function serializedRequest(request: Request, body: string, attempts: number): StoredRequest {
  const headers: Record<string, string> = {};
  for (const name of ["linear-signature", "linear-delivery", "linear-event", "content-type"]) {
    const value = request.headers.get(name);
    if (value) headers[name] = value;
  }
  return { url: request.url, body, headers, attempts, createdAt: Date.now(), nextAttemptAt: Date.now() };
}
function rehydrate(item: StoredRequest): Request {
  return new Request(item.url, { method: "POST", headers: item.headers, body: item.body });
}

async function scheduleNext(storage: StorageLike): Promise<void> {
  const pending = await pendingRecords(storage);
  if (!pending.length) { await storage.deleteAlarm(); return; }
  const circuit = await storage.get<number>(CIRCUIT) ?? 0;
  const next = Math.min(...pending.map(([, item]) => Math.min(expiresAt(item), Math.max(item.nextAttemptAt, circuit))));
  await storage.setAlarm(Math.max(Date.now() + 1000, next));
}

async function attempt(
  storage: StorageLike, key: string, item: StoredRequest,
  dispatch: (request: Request) => Promise<Response>,
): Promise<Response> {
  if (item.attempts >= MAX_ATTEMPTS || expiresAt(item) <= Date.now()) {
    await archive(storage, key, item, "expired_or_exhausted");
    return Response.json({ ok: false, error: "delivery_expired" }, { status: 410 });
  }
  let response: Response;
  try { response = await dispatch(rehydrate(item)); }
  catch (error) {
    console.error("Durable delivery attempt failed", { key, error: String(error) });
    response = Response.json({ ok: false, error: "delivery_retry_scheduled" }, { status: 503 });
  }
  if (response.ok) {
    await storage.put(ACCEPTED + key, Date.now());
    await storage.delete(PREFIX + key);
    await storage.delete(CIRCUIT);
    return response;
  }
  const attempts = item.attempts + 1;
  const retryable = response.status >= 500 || [408, 409, 425, 429].includes(response.status);
  if (!retryable || attempts >= MAX_ATTEMPTS || expiresAt(item) <= Date.now()) {
    await archive(storage, key, { ...item, attempts }, retryable ? "retry_exhausted" : "permanent_http_" + response.status);
  } else {
    await storage.put(PREFIX + key, { ...item, attempts, nextAttemptAt: Date.now() + 60_000 * 2 ** (attempts - 1) });
    if (response.status >= 500) await storage.put(CIRCUIT, Date.now() + CIRCUIT_MS);
  }
  return response;
}

export async function coordinateWebhook(
  storage: StorageLike, request: Request,
  dispatch: (request: Request) => Promise<Response>, mode = "paused",
): Promise<Response> {
  if (!active(mode)) {
    await storage.deleteAlarm();
    return Response.json({ ok: false, error: "delivery_" + (mode === "disabled" ? "disabled" : "paused") }, { status: 503 });
  }
  const key = await deliveryKey(request);
  if (await storage.get(ACCEPTED + key)) return Response.json({ ok: true, duplicate: true });
  if (await storage.get(DEAD + key)) return Response.json({ ok: false, error: "delivery_archived" }, { status: 410 });
  const old = await storage.get<StoredRequest>(PREFIX + key);
  const item = old || serializedRequest(request, await request.clone().text(), 0);
  if (!old) await storage.put(PREFIX + key, item);
  const circuit = await storage.get<number>(CIRCUIT) ?? 0;
  if (Math.max(item.nextAttemptAt, circuit) > Date.now()) {
    await scheduleNext(storage);
    return Response.json({ ok: false, error: "delivery_retry_scheduled" }, { status: 503 });
  }
  // Persist an alarm before external operations for crash recovery.
  await scheduleNext(storage);
  const response = await attempt(storage, key, item, dispatch);
  await scheduleNext(storage);
  return response;
}

export async function retryPendingWebhooks(
  storage: StorageLike, dispatch: (request: Request) => Promise<Response>, mode = "paused",
): Promise<void> {
  if (!active(mode)) { await storage.deleteAlarm(); return; }
  const now = Date.now();
  const items = (await pendingRecords(storage)).sort((a, b) =>
    Math.min(a[1].nextAttemptAt, expiresAt(a[1])) - Math.min(b[1].nextAttemptAt, expiresAt(b[1])));
  let processed = 0;
  for (const [fullKey, item] of items) {
    if (processed >= BATCH_SIZE) break;
    const key = fullKey.slice(PREFIX.length);
    if (expiresAt(item) <= now || item.attempts >= MAX_ATTEMPTS) {
      await archive(storage, key, item, "expired_or_exhausted");
      processed++;
    } else if (item.nextAttemptAt <= now && (await storage.get<number>(CIRCUIT) ?? 0) <= Date.now()) {
      await attempt(storage, key, item, dispatch);
      processed++;
    }
  }
  await scheduleNext(storage);
}

/** Verify before resolving a DO to prevent unauthorized callers from
 * manufacturing per-organization coordinator instances. */
export async function routeWebhookToCoordinator(
  request: Request,
  namespace: DurableObjectNamespace,
  serviceName: string,
  verifySignature: (body: string, signature: string) => Promise<boolean>,
): Promise<Response> {
  const raw = await request.clone().text();
  if (!await verifySignature(raw, request.headers.get("linear-signature") || "")) {
    return Response.json({ ok: false, error: "Invalid Linear signature" }, { status: 401 });
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }
  if (!validateWebhookFreshness(payload, request.headers.get("linear-timestamp"))) {
    return Response.json({ ok: false, error: "Invalid or expired Linear webhook timestamp" }, { status: 401 });
  }
  const org = payload.organizationId;
  if (typeof org !== "string" || !org || org.length > 256) {
    return Response.json({ ok: false, error: "Invalid organizationId" }, { status: 400 });
  }
  // Normalize unsigned delivery identity before persistence and dispatch,
  // so both Durable Object and Worker KV dedupe use the signed body.
  const key = await deliveryKey(request);
  const headers = new Headers(request.headers);
  headers.set("linear-delivery", key);
  const authenticated = new Request(request, { headers });
  const id = namespace.idFromName(`${serviceName}:${org}`);
  return namespace.get(id).fetch(authenticated);
}

/** Route completion writes through the same organization-scoped coordinator
 * so webhook token refresh and session completion cannot rotate concurrently. */
export async function routeCompleteToCoordinator(
  request: Request,
  namespace: DurableObjectNamespace,
  serviceName: string,
  bridgeSecret: string,
  resolveSessionOrganization: (sessionId: string) => Promise<string | null>,
): Promise<Response> {
  if (request.headers.get("authorization") !== `Bearer ${bridgeSecret}`) {
    return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  let payload: Record<string, unknown>;
  try {
    payload = await request.clone().json() as Record<string, unknown>;
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON" }, { status: 400 });
  }
  const sessionId = payload.agentSessionId;
  if (typeof sessionId !== "string" || !sessionId) {
    return Response.json({ ok: false, error: "Missing agentSessionId" }, { status: 400 });
  }
  const org = typeof payload.organizationId === "string" && payload.organizationId
    ? payload.organizationId : await resolveSessionOrganization(sessionId);
  if (!org || org.length > 256) {
    return Response.json({ ok: false, error: "Organization mapping missing" }, { status: 404 });
  }
  return namespace.get(namespace.idFromName(`${serviceName}:${org}`)).fetch(request);
}

/** Keep Linear Agent Activity idempotency independent from bridge acceptance.
 * The per-organization coordinator serializes requests before calling this. */
export async function onceDeliveryActivity(
  storage: StorageLike,
  key: string,
  perform: () => Promise<void>,
): Promise<void> {
  const marker = `activity:${key}`;
  if (await storage.get(marker)) return;
  await perform();
  await storage.put(marker, Date.now());
}
