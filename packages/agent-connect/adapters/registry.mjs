import { adapter as localChatgpt } from './chatgbt.mjs';
import { remoteCall } from '../transport/ssh-client.mjs';
const chatgbt = {
  ...localChatgpt,
  async send({ message, env, logger, requestId, signal }) {
    if (env.CHATGPT_TRANSPORT !== 'ssh') return localChatgpt.send({ message, env, logger, signal });
    const reply = await remoteCall({ message, conversationId: env.CHATGPT_UUID || '', requestId, env, signal });
    return reply.text;
  },
};
import { adapter as od } from './opendesign.mjs';
import { adapter as ch } from './openchamber.mjs';
import { adapter as oc } from './opencode.mjs';

export const ADAPTERS = {
  chatgbt,
  od,
  ch,
  oc,
};

const ALIASES = {
  chatgbt: 'chatgbt',
  chatgpt: 'chatgbt',
  gpt: 'chatgbt',
  od: 'od',
  opendesign: 'od',
  odchat: 'od',
  ch: 'ch',
  openchamber: 'ch',
  chchat: 'ch',
  oc: 'oc',
  opencode: 'oc',
  occhat: 'oc',
};

export function resolveAgentId(name) {
  const key = String(name ?? '').trim().toLowerCase();
  const id = ALIASES[key];
  if (!id) {
    throw new Error(`Unknown agent "${name}". Expected one of: chatgbt, od, ch, oc.`);
  }
  return id;
}

export function getAdapter(name) {
  return ADAPTERS[resolveAgentId(name)];
}
