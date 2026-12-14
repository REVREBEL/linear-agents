import http from 'node:http';
import { Readable } from 'node:stream';

const SUPPORTED_PROTOCOLS = new Set(['2025-11-25', '2025-06-18']);
const APPROVED_TOOLS = new Set([
  'notebook_list', 'notebook_describe', 'source_list', 'source_read',
  'source_search', 'chat_ask', 'chat_start', 'chat_status', 'chat_cancel',
]);
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_LIST_RESPONSE_BYTES = 2 * 1024 * 1024;
const SESSION_ID = /^[\x21-\x7E]{1,256}$/;
const SESSION_TTL_MS = 12 * 60 * 60_000;
const MAX_SESSIONS = 10_000;

function json(response, status, value, headers = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  response.end(JSON.stringify(value));
}

async function readRequestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw Error('BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Error('INVALID_JSON'); }
}

function validJsonRpc(body) {
  return body && typeof body === 'object' && !Array.isArray(body) &&
    body.jsonrpc === '2.0' && typeof body.method === 'string' &&
    (body.id === undefined || ['string', 'number'].includes(typeof body.id));
}

function isAllowedTool(principal, name) {
  return typeof name === 'string' && APPROVED_TOOLS.has(name) &&
    principal.allowedTools.includes(name);
}

function filterToolList(payload, principal) {
  if (!payload || typeof payload !== 'object' ||
      !Array.isArray(payload.result?.tools)) return payload;
  return {
    ...payload,
    result: {
      ...payload.result,
      tools: payload.result.tools.filter(tool => isAllowedTool(principal, tool?.name)),
    },
  };
}

function transformSseTools(text, principal) {
  return text.split(/\r?\n\r?\n/).map(block => {
    if (!block) return block;
    const lines = block.split(/\r?\n/);
    const indexes = [];
    const data = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('data:')) {
        indexes.push(i);
        data.push(lines[i].slice(5).replace(/^ /, ''));
      }
    }
    if (!indexes.length) return block;
    const payload = filterToolList(JSON.parse(data.join('\n')), principal);
    const first = indexes[0];
    const remaining = lines.filter((_, i) => !indexes.includes(i));
    remaining.splice(first, 0, 'data: ' + JSON.stringify(payload));
    return remaining.join('\n');
  }).join('\n\n');
}

async function boundedText(response, limit) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw Error('UPSTREAM_RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString('utf8');
}

function responseHeaders(upstream, sessionId = null) {
  const headers = {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  for (const name of ['content-type', 'mcp-protocol-version', 'retry-after']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  const upstreamSession = upstream.headers.get('mcp-session-id');
  if (sessionId || upstreamSession)
    headers['mcp-session-id'] = sessionId || upstreamSession;
  return headers;
}

function pipeResponse(upstream, response, sessionId = null, cleanup = () => {}) {
  response.writeHead(upstream.status, responseHeaders(upstream, sessionId));
  if (!upstream.body) {
    cleanup();
    return response.end();
  }
  const stream = Readable.fromWeb(upstream.body);
  const finish = () => cleanup();
  stream.once('end', finish);
  stream.once('error', () => {
    finish();
    response.destroy();
  });
  response.once('close', finish);
  stream.pipe(response);
}

function validateUpstreamUrl(value) {
  let url;
  try { url = new URL(value); }
  catch { throw TypeError('INVALID_NOTEBOOKLM_UPSTREAM_URL'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' ||
      url.pathname !== '/mcp' || url.username || url.password ||
      url.search || url.hash)
    throw TypeError('NOTEBOOKLM_UPSTREAM_MUST_BE_LOOPBACK_MCP');
  return url.href;
}

/**
 * Streamable HTTP proxy to the local notebooklm-py service. MCP session IDs
 * remain upstream-issued and are bound to one opaque, job-scoped capability
 * for one authenticated Linear agent session.
 */
export function createNotebookLmMcpProxy({
  upstreamUrl = 'http://127.0.0.1:9420/mcp',
  fetchImpl = fetch,
  loadScope = async () => new Map(),
  now = () => Date.now(),
  requestTimeoutMs = 180_000,
}) {
  const endpoint = validateUpstreamUrl(upstreamUrl);
  if (typeof fetchImpl !== 'function' || typeof now !== 'function' ||
      !Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1_000 ||
      requestTimeoutMs > 300_000)
    throw TypeError('INVALID_NOTEBOOKLM_PROXY_CONFIGURATION');
  const sessions = new Map();

  function sessionFor(sessionId, principal) {
    const session = typeof sessionId === 'string' ? sessions.get(sessionId) : null;
    if (!session || session.expiresAt <= now() ||
        principal.expiresAt <= now() ||
        session.identityKey !== principal.identityKey ||
        session.capabilityId !== principal.capabilityId ||
        session.jobKey !== principal.jobKey ||
        session.agentSessionId !== principal.agentSessionId ||
        session.tenantId !== principal.tenantId ||
        session.agentId !== principal.agentId ||
        session.workerName !== principal.workerName) {
      if (session && session.expiresAt <= now()) sessions.delete(sessionId);
      return null;
    }
    return session;
  }

  async function upstreamRequest(request, response, body, sessionId = null) {
    const headers = {
      Accept: request.headers.accept || 'application/json, text/event-stream',
    };
    if (request.method === 'POST') headers['Content-Type'] = 'application/json';
    const protocol = request.headers['mcp-protocol-version'];
    if (protocol) headers['MCP-Protocol-Version'] = protocol;
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    const onAborted = () => controller.abort();
    const onResponseClose = () => {
      if (!response.writableEnded) controller.abort();
    };
    request.once('aborted', onAborted);
    response.once('close', onResponseClose);
    const cleanup = () => {
      clearTimeout(timer);
      request.off('aborted', onAborted);
      response.off('close', onResponseClose);
    };
    try {
      const upstream = await fetchImpl(endpoint, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
        redirect: 'error',
      });
      // Bound time-to-headers, not the lifetime of a streamed MCP response.
      clearTimeout(timer);
      return { upstream, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  }


  async function handle(request, response, principal, { revalidate } = {}) {
    if (!principal || typeof principal.identityKey !== 'string' ||
        typeof principal.capabilityId !== 'string' ||
        typeof principal.jobKey !== 'string' ||
        typeof principal.agentSessionId !== 'string' ||
        typeof principal.tenantId !== 'string' ||
        typeof principal.agentId !== 'string' ||
        typeof principal.workerName !== 'string' ||
        !Array.isArray(principal.allowedTools) ||
        !Number.isSafeInteger(principal.expiresAt) || principal.expiresAt <= now()) {
      return json(response, 401, { error: 'NOTEBOOKLM_CAPABILITY_NOT_AUTHORIZED' });
    }
    const method = request.method;
    if (!['POST', 'GET', 'DELETE'].includes(method)) {
      response.setHeader('Allow', 'POST, GET, DELETE');
      return json(response, 405, { error: 'METHOD_NOT_ALLOWED' });
    }

    let body;
    if (method === 'POST') {
      try { body = await readRequestBody(request); }
      catch (error) {
        return json(response, error.message === 'BODY_TOO_LARGE' ? 413 : 400,
          { error: error.message });
      }
      if (!validJsonRpc(body)) return json(response, 400, { error: 'INVALID_JSONRPC' });
    }

    if (typeof revalidate === 'function') {
      const current = await revalidate().catch(() => null);
      if (!current || current.identityKey !== principal.identityKey ||
          current.capabilityId !== principal.capabilityId ||
          current.jobKey !== principal.jobKey ||
          current.agentSessionId !== principal.agentSessionId ||
          current.tenantId !== principal.tenantId ||
          current.agentId !== principal.agentId ||
          current.workerName !== principal.workerName ||
          current.expiresAt <= now()) {
        return json(response, 401, { error: 'NOTEBOOKLM_CAPABILITY_REVOKED' });
      }
      principal = current;
    }

    if (method === 'POST' && body.method === 'initialize') {
      if (request.headers['mcp-session-id']) {
        return json(response, 400, { error: 'SESSION_ID_NOT_ALLOWED_ON_INITIALIZE' });
      }
      const version = body.params?.protocolVersion;
      if (!SUPPORTED_PROTOCOLS.has(version) ||
          (request.headers['mcp-protocol-version'] &&
            request.headers['mcp-protocol-version'] !== version)) {
        return json(response, 400, {
          jsonrpc: '2.0', id: body.id ?? null,
          error: { code: -32022, message: 'UNSUPPORTED_PROTOCOL_VERSION',
            data: { supported: [...SUPPORTED_PROTOCOLS], requested: version ?? null } },
        });
      }
      let upstreamCall;
      try { upstreamCall = await upstreamRequest(request, response, body); }
      catch { return json(response, 502, { error: 'NOTEBOOKLM_UPSTREAM_UNAVAILABLE' }); }
      const { upstream, cleanup } = upstreamCall;
      const sessionId = upstream.headers.get('mcp-session-id');
      if (!upstream.ok || !sessionId || !SESSION_ID.test(sessionId)) {
        await boundedText(upstream, 64 * 1024).catch(() => '');
        cleanup();
        return json(response, 502, { error: 'NOTEBOOKLM_UPSTREAM_SESSION_FAILED' });
      }
      const createdAt = now();
      for (const [id, session] of sessions) {
        if (session.expiresAt <= createdAt) sessions.delete(id);
      }
      if (sessions.size >= MAX_SESSIONS) {
        await fetchImpl(endpoint, {
          method: 'DELETE', headers: { 'Mcp-Session-Id': sessionId },
          signal: AbortSignal.timeout(5_000), redirect: 'error',
        }).catch(() => {});
        cleanup();
        return json(response, 503, { error: 'MCP_SESSION_CAPACITY' });
      }
      const expiresAt = createdAt + SESSION_TTL_MS;
      if (expiresAt <= createdAt) {
        await fetchImpl(endpoint, {
          method: 'DELETE', headers: { 'Mcp-Session-Id': sessionId },
          signal: AbortSignal.timeout(5_000), redirect: 'error',
        }).catch(() => {});
        cleanup();
        return json(response, 401, { error: 'NOTEBOOKLM_CAPABILITY_EXPIRED' });
      }
      sessions.set(sessionId, Object.freeze({
        identityKey: principal.identityKey,
        capabilityId: principal.capabilityId,
        jobKey: principal.jobKey,
        agentSessionId: principal.agentSessionId,
        tenantId: principal.tenantId,
        agentId: principal.agentId,
        workerName: principal.workerName,
        createdAt,
        tasks: new Map(),
        expiresAt,
      }));
      return pipeResponse(upstream, response, sessionId, cleanup);
    }

    const sessionId = request.headers['mcp-session-id'];
    const session = sessionFor(sessionId, principal);
    if (!session)
      return json(response, 401, { error: 'MCP_SESSION_NOT_AUTHORIZED' });

    if (method === 'GET') return json(response, 405, { error: 'MCP_GET_NOT_SUPPORTED' });
    if (method === 'POST') {
      if (body.method === 'tools/call') {
        if (!isAllowedTool(principal, body.params?.name))
          return json(response, 403, { error: 'TOOL_NOT_AUTHORIZED' });
        let scope;
        try { scope = await loadScope(principal.tenantId); }
        catch { return json(response, 403, { error: 'NOTEBOOK_SCOPE_UNAVAILABLE' }); }
        const name = body.params.name;
        const args = body.params.arguments ?? {};
        if (!args || typeof args !== 'object' || Array.isArray(args))
          return json(response, 400, { error: 'INVALID_TOOL_ARGUMENTS' });
        if (name === 'notebook_list') {
          // Do not call the account-wide upstream listing. Only configured
          // notebook IDs are disclosed; pagination is scoped to this tenant.
          const limit = args.limit ?? 50, offset = args.offset ?? 0;
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
              !Number.isSafeInteger(offset) || offset < 0)
            return json(response, 400, { error: 'INVALID_NOTEBOOK_PAGINATION' });
          const ids = [...scope.keys()];
          const data = { notebooks: ids.slice(offset, offset + limit).map(id => ({ id })),
            total: ids.length, offset, has_more: offset + limit < ids.length };
          return json(response, 200, { jsonrpc: '2.0', id: body.id,
            result: { structuredContent: data, content: [{type: 'text', text: JSON.stringify(data)}] } });
        }
        // Only canonical notebook IDs, never title/prefix resolution.
        if (typeof args.notebook !== 'string' || !scope.has(args.notebook) ||
            Object.hasOwn(args, 'notebook_id'))
          return json(response, 403, { error: 'NOTEBOOK_NOT_AUTHORIZED' });
        if (name.startsWith('chat_')) {
          // Upstream defaults to the account's most recent conversation.
          // Never permit implicit conversation selection or unowned task IDs.
          if (typeof args.conversation_id !== 'string' ||
              !scope.get(args.notebook).has(args.conversation_id))
            return json(response, 403, { error: 'CONVERSATION_NOT_AUTHORIZED' });
          if (args.task_id !== undefined && args.task_id !== null)
            return json(response, 403, { error: 'DETACHED_TASK_NOT_AUTHORIZED' });
          // Detached work cannot yet be safely bound to a capability across
          // relay restarts. Fail closed until that ownership is implemented.
          if (name === 'chat_start')
            return json(response, 403, { error: 'DETACHED_TASK_NOT_AUTHORIZED' });
        }
      } else if (![
        'tools/list', 'ping', 'notifications/initialized',
        'notifications/cancelled',
      ].includes(body.method)) {
        return json(response, 403, { error: 'MCP_METHOD_NOT_AUTHORIZED' });
      }
    }

    // Scope lookup and request validation can await I/O. Revalidate again
    // at the forwarding boundary, including the current tool grant.
    if (typeof revalidate === 'function') {
      const current = await revalidate().catch(() => null);
      if (!current || !sessionFor(sessionId, current))
        return json(response, 401, { error: 'NOTEBOOKLM_CAPABILITY_REVOKED' });
      if (method === 'POST' && body.method === 'tools/call' &&
          !isAllowedTool(current, body.params?.name))
        return json(response, 403, { error: 'TOOL_NOT_AUTHORIZED' });
      principal = current;
    }
    let upstreamCall;
    try {
      upstreamCall = await upstreamRequest(request, response, body, sessionId);
    } catch {
      return json(response, 502, { error: 'NOTEBOOKLM_UPSTREAM_UNAVAILABLE' });
    }
    const { upstream, cleanup } = upstreamCall;

    if (method === 'DELETE') {
      sessions.delete(sessionId);
      return pipeResponse(upstream, response, null, cleanup);
    }
    if (upstream.status === 404 || upstream.status === 410) {
      sessions.delete(sessionId);
      return pipeResponse(upstream, response, sessionId, cleanup);
    }
    if (method === 'POST' && body.method === 'tools/list' && upstream.ok) {
      const contentType = upstream.headers.get('content-type') || '';
      try {
        const text = await boundedText(upstream, MAX_LIST_RESPONSE_BYTES);
        const filtered = contentType.includes('text/event-stream')
          ? transformSseTools(text, principal)
          : JSON.stringify(filterToolList(JSON.parse(text), principal));
        response.writeHead(upstream.status, responseHeaders(upstream, sessionId));
        response.end(filtered);
        cleanup();
        return;
      } catch (error) {
        cleanup();
        return json(response, 502, { error: 'NOTEBOOKLM_TOOLS_LIST_INVALID' });
      }
    }
    // Preserve NotebookLM answer text, citations, structuredContent and
    // conversation IDs exactly as returned by the upstream MCP server.
    return pipeResponse(upstream, response, sessionId, cleanup);
  }

  return Object.freeze({
    handle,
    inspect: () => Object.freeze({
      endpoint, activeSessions: sessions.size,
      approvedTools: [...APPROVED_TOOLS].sort(),
    }),
  });
}
