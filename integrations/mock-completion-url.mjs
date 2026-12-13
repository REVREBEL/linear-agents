/**
 * Validate the only callback endpoint that may receive the Bridge shared secret
 * from the Mock Agent completion client.
 */
export function isValidMockCompletionUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const endpoint = new URL(value);
    return endpoint.protocol === "https:" &&
      endpoint.hostname === "linear-mock.revrebel.io" &&
      endpoint.pathname === "/complete" &&
      !endpoint.username &&
      !endpoint.password &&
      !endpoint.search &&
      !endpoint.hash;
  } catch {
    return false;
  }
}
