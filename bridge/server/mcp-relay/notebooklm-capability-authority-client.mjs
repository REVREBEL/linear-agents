import http from 'node:http';
import { createHash, createHmac, randomUUID } from 'node:crypto';

function signature(secret, timestamp, nonce, method, pathname, body) {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', secret)
    .update([timestamp, nonce, method, pathname, bodyHash].join('\n'))
    .digest('hex');
}

export function createNotebookLmCapabilityAuthorityClient({
  socketPath = '/run/notebooklm-authority/authority.sock',
  secret,
  now = () => Date.now(),
  timeoutMs = 5_000,
} = {}) {
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') ||
      typeof secret !== 'string' || Buffer.byteLength(secret) < 32 ||
      typeof now !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 100) {
    throw TypeError('NOTEBOOKLM_AUTHORITY_CLIENT_CONFIGURATION_REQUIRED');
  }

  async function request(method, pathname, value) {
    const body = value === undefined ? '' : JSON.stringify(value);
    const timestamp = String(now());
    const nonce = randomUUID();
    const headers = {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'x-notebooklm-authority-timestamp': timestamp,
      'x-notebooklm-authority-nonce': nonce,
      'x-notebooklm-authority-signature': signature(
        secret, timestamp, nonce, method, pathname, body,
      ),
    };
    return await new Promise((resolve, reject) => {
      const req = http.request({
        socketPath, path: pathname, method, headers,
        timeout: timeoutMs,
      }, response => {
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > 64 * 1024) {
            response.destroy(Error('NOTEBOOKLM_AUTHORITY_RESPONSE_TOO_LARGE'));
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          let result = {};
          try { result = Buffer.concat(chunks).length
            ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}; }
          catch { return reject(Error('NOTEBOOKLM_AUTHORITY_INVALID_RESPONSE')); }
          if (response.statusCode < 200 || response.statusCode >= 300) {
            return reject(Error(result.error || 'NOTEBOOKLM_AUTHORITY_REQUEST_FAILED'));
          }
          resolve(result);
        });
      });
      req.on('timeout', () => req.destroy(Error('NOTEBOOKLM_AUTHORITY_TIMEOUT')));
      req.on('error', reject);
      req.end(body);
    });
  }

  return Object.freeze({
    async revokeMatching(jobKey, options = {}) {
      return (await request('POST', '/v1/revoke-matching', { jobKey, reason: options.reason })).count;
    },
    async put(record) {
      const result = await request('POST', '/v1/capabilities', record);
      return result.record;
    },
    async get(id) {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return null;
      try { return (await request('GET', '/v1/capabilities/' + id)).record || null; }
      catch (error) {
        if (error.message === 'NOTEBOOKLM_CAPABILITY_NOT_FOUND') return null;
        throw error;
      }
    },
    async renew(id, {expiresAt}) {
      return (await request('POST', '/v1/capabilities/' + id + '/renew', {expiresAt})).renewed === true;
    },
    async revoke(id, options = {}) {
      if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) return false;
      const result = await request('POST', '/v1/capabilities/' + id + '/revoke', options);
      return result.revoked === true;
    },
  });
}

export function createNotebookLmAuthoritySignatureForTest(secret, timestamp, nonce, method, pathname, body = '') {
  return signature(secret, timestamp, nonce, method, pathname, body);
}
