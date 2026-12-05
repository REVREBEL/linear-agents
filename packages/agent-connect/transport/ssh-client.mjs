import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const HOST = /^[a-zA-Z0-9_.@-]+$/;
const ABS_PATH = /^\/[a-zA-Z0-9_./ -]+$/;
const REQUEST_ID = /^[a-f0-9-]{36}$/i;
const CHAT_UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function validateSshConfig(env) {
  const host = env.AGENT_CONNECT_SSH_HOST || '';
  const node = env.AGENT_CONNECT_REMOTE_NODE || '/usr/local/bin/node';
  const entry = env.AGENT_CONNECT_REMOTE_ENTRY || '';
  if (!HOST.test(host) || host.startsWith('-')) throw Error('Invalid remote SSH alias');
  if (!ABS_PATH.test(node) || node.includes('..') || !ABS_PATH.test(entry) || entry.includes('..'))
    throw Error('Remote executable and endpoint must be absolute approved paths');
  return { host, node, entry };
}
const quote = s => "'" + s.replaceAll("'", "'\''") + "'";
export function remoteArgs(env) {
  const { host, node, entry } = validateSshConfig(env);
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10', host, 'exec ' + quote(node) + ' ' + quote(entry)];
}
export async function remoteCall({ operation = 'send', message = '', conversationId = '', requestId = randomUUID(), env, signal, spawnImpl = spawn }) {
  if (!REQUEST_ID.test(requestId)) throw Error('Invalid correlation request ID');
  if (!['send', 'ping', 'lookup'].includes(operation)) throw Error('Unsupported transport operation');
  if (typeof message !== 'string' || message.length > 16000 || (operation !== 'ping' && !message.trim()))
    throw Error('Invalid remote message');
  if (typeof conversationId !== 'string' || conversationId.length > 128)
    throw Error('Invalid conversation ID');
  if (operation !== 'ping' && !CHAT_UUID.test(conversationId))
    throw Error('Pinned remote ChatGPT conversation UUID required');
  const args = remoteArgs(env);
  const payload = JSON.stringify({ version: 1, operation, message, conversationId, requestId }) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > 20000) throw Error('Serialized SSH request too large');
  return await new Promise((resolve, reject) => {
    const child = spawnImpl('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'], ...(signal ? { signal } : {}) });
    let stdout = '', stderr = '', settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(Error('Remote request timed out; outcome uncertain: ' + requestId));
    }, 180000);
    child.stdout.on('data', data => {
      stdout += data.toString();
      if (stdout.length > 1048576) { child.kill('SIGTERM'); finish(Error('Remote response exceeded bound')); }
    });
    child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-2000); });
    child.on('error', finish);
    child.stdin.on('error', finish);
    child.once('close', code => {
      if (code !== 0) return finish(Error('Remote transport failed (exit ' + code + '): ' + stderr));
      try {
        const reply = JSON.parse(stdout);
        if (reply.requestId !== requestId || reply.ok !== true)
          return finish(Error('Remote response was rejected: ' + String(reply.error || 'mismatched identity')));
        finish(null, reply);
      } catch { finish(Error('Invalid remote response protocol')); }
    });
    child.stdin.end(payload);
  });
}
