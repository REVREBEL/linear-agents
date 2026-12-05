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
        typeof sessionId !== 'string' || !sessionId.trim()) throw deny();
    const env = { ...(await readEnv()) };
    if (provider === 'chatgbt') {
      if (env.CHATGPT_TRANSPORT !== 'ssh' ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(conversationId || ''))
        throw deny();
      env.CHATGPT_UUID = conversationId;
    } else {
      // Scope each session to the independently verified job session,
      // never a saved default from another user's local CLI.
      env[key] = sessionId;
    }
    const output = await adapter.send({ message, env });
    if (typeof output !== 'string') throw deny();
    return output;
  };
}
