#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { adapter as chatgpt } from '../adapters/chatgbt.mjs';
import { loadEnv } from '../state/env-store.mjs';
const ID = /^[a-f0-9-]{36}$/i;
const CHAT_UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
async function readRequest() {
  let input = '';
  for await (const chunk of process.stdin) {
    input += chunk.toString();
    if (input.length > 20000) throw Error('Request too large');
  }
  const r = JSON.parse(input);
  if (r.version !== 1 || !ID.test(r.requestId || '') ||
      !['ping', 'send'].includes(r.operation) ||
      typeof r.message !== 'string' || r.message.length > 16000 ||
      typeof r.conversationId !== 'string' || r.conversationId.length > 128 ||
      (r.operation === 'send' && (!r.message.trim() || !CHAT_UUID.test(r.conversationId))))
    throw Error('Invalid transport request');
  return r;
}
async function processRequest(r) {
  if (r.operation === 'ping') return { ok: true, requestId: r.requestId, host: process.platform };
  const dir = path.join(os.homedir(), '.config/chats/bridge/remote-requests');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const claim = path.join(dir, r.requestId);
  const record = path.join(claim, 'result.json');
  try {
    const previous = JSON.parse(await fs.readFile(record, 'utf8'));
    // Never replay same correlation ID with different message or session.
    const { createHash } = await import('node:crypto');
    const digest = createHash('sha256').update(JSON.stringify([r.message, r.conversationId])).digest('hex');
    if (digest !== previous.digest) throw Error('Request ID collision');
    return previous.reply;
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try { await fs.mkdir(claim, { mode: 0o700 }); }
  catch (e) {
    if (e.code === 'EEXIST') throw Error('Request already claimed; outcome unknown (no automatic replay)');
    throw e;
  }
  const { createHash } = await import('node:crypto');
  const digest = createHash('sha256').update(JSON.stringify([r.message, r.conversationId])).digest('hex');
  const env = await loadEnv();
  // Remote requests never inherit the Mac default conversation.
  env.CHATGPT_UUID = r.conversationId;
  const result = await chatgpt.send({ message: r.message, env });
  const reply = { ok: true, requestId: r.requestId, text: result };
  await fs.writeFile(record, JSON.stringify({ digest, reply }), { mode: 0o600, flag: 'wx' });
  return reply;
}
try {
  const request = await readRequest();
  const result = await processRequest(request);
  process.stdout.write(JSON.stringify(result) + '\n');
} catch (error) {
  process.stderr.write('Agent-Connect remote request rejected: ' + error.message + '\n');
  process.exitCode = 1;
}
