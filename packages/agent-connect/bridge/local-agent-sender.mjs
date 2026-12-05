// Restricted transport binding: Bridge owns admission; adapters own conversations.
// This library has no HTTP endpoint, general shell execution or PR authority.
import { ADAPTERS } from '../adapters/registry.mjs';
import { loadEnv } from '../state/env-store.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';

const KEYS = Object.freeze({
  oc: 'OC_SESSION_ID',
  ch: 'CH_SESSION_ID',
  od: 'OD_CONV_ID',
  chatgbt: 'CHATGPT_UUID',
});
const deny = () => Error('AGENT_CONNECT_PROVIDER_DENIED');

export function createLocalAgentSender({ readEnv = loadEnv, adapters = ADAPTERS } = {}) {
  if (typeof readEnv !== 'function') throw deny();
  return async function send({ provider, message, sessionId, conversationId, role, requestId, signal }) {
    const key = KEYS[provider];
    const adapter = adapters[provider];
    if (!key || typeof adapter?.send !== 'function' ||
        !['coding', 'review'].includes(role) ||
        typeof message !== 'string' || !message.trim() ||
        typeof sessionId !== 'string' || !sessionId.trim() ||
        typeof conversationId !== 'string' || !conversationId.trim() ||
        typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId)) throw deny();
    const env = { ...(await readEnv()) };
    if (!path.isAbsolute(env.CHAT_DIR || '')) throw deny();
    const st = await fs.lstat(env.CHAT_DIR);
    if (!st.isDirectory() || st.isSymbolicLink() ||
        st.uid !== process.getuid?.() || (st.mode & 0o077)) throw deny();
    if (Buffer.byteLength(JSON.stringify({ version: 1, operation: 'send',
      message, conversationId, requestId }), 'utf8') > 20000) throw deny();

    if (provider === 'chatgbt') {
      if (env.CHATGPT_TRANSPORT !== 'ssh' ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(conversationId))
        throw deny();
      env.CHATGPT_UUID = conversationId;
    } else {
      // Linear session and native session are separate. Only the verified
      // native conversation may override a local default.
      env[key] = conversationId;
    }
    const output = await adapter.send({ message, env, requestId, signal,
      noAmbiguousRetry: true });
    if (typeof output !== 'string') throw deny();
    return output;
  };
}
