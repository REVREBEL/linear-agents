// Restricted transport binding: Bridge owns admission; adapters own conversations.
// This library has no HTTP endpoint, general shell execution or PR authority.
import { ADAPTERS } from '../adapters/registry.mjs';
import { loadEnv } from '../state/env-store.mjs';

const KEYS = Object.freeze({
  oc: 'OC_SESSION_ID',
  ch: 'CH_SESSION_ID',
  od: 'OD_CONV_ID',
  chatgbt: 'CHATGPT_UUID',
});
const deny = () => Error('AGENT_CONNECT_PROVIDER_DENIED');

export function createLocalAgentSender({ readEnv = loadEnv, adapters = ADAPTERS } = {}) {
  if (typeof readEnv !== 'function') throw deny();
  return async function send({ provider, message, sessionId, conversationId, role }) {
    const key = KEYS[provider];
    const adapter = adapters[provider];
    if (!key || typeof adapter?.send !== 'function' ||
        !['coding', 'review'].includes(role) ||
        typeof message !== 'string' || !message.trim() ||
        typeof sessionId !== 'string' || !sessionId.trim() ||
        typeof conversationId !== 'string' || !conversationId.trim()) throw deny();
    const env = { ...(await readEnv()) };
    if (provider === 'chatgbt') {
      if (env.CHATGPT_TRANSPORT !== 'ssh' ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(conversationId || ''))
        throw deny();
      env.CHATGPT_UUID = conversationId;
    } else {
      // Linear session and native session are separate. Only the verified
      // native conversation may override a local default.
      env[key] = conversationId;
    }
    const output = await adapter.send({ message, env });
    if (typeof output !== 'string') throw deny();
    return output;
  };
}
