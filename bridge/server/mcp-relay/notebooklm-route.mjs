function json(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'WWW-Authenticate': 'Bearer',
  });
  response.end(JSON.stringify(value));
  return true;
}

/**
 * Authenticated route adapter for a separately bound, loopback-only MCP
 * listener. It deliberately does not mount on the Linear /jobs listener.
 */
export function createNotebookLmMcpRoute({
  capabilityAuthority, proxy, pathname = '/mcp/notebooklm',
}) {
  if (typeof capabilityAuthority?.authenticate !== 'function' ||
      typeof proxy?.handle !== 'function' ||
      pathname !== '/mcp/notebooklm') {
    throw TypeError('NOTEBOOKLM_MCP_ROUTE_CONFIGURATION_REQUIRED');
  }
  return async function handleNotebookLmMcpRoute(request, response, { url }) {
    if (url.pathname !== pathname) return false;
    if (url.search || url.hash) return json(response, 400, { error: 'INVALID_MCP_URL' });
    const authorization = request.headers.authorization;
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
      return json(response, 401, { error: 'NOTEBOOKLM_CAPABILITY_REQUIRED' });
    }
    const token = authorization.slice(7);
    const principal = await capabilityAuthority.authenticate(token)
      .catch(() => null);
    if (!principal) return json(response, 401, { error: 'NOTEBOOKLM_CAPABILITY_INVALID' });
    await proxy.handle(request, response, principal, {
      revalidate: () => capabilityAuthority.authenticate(token),
    });
    return true;
  };
}
