import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

export function parseOpenCodeNdjson(ndjson) {
  const chunks = [];
  let sessionId = '';
  for (const line of String(ndjson ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!sessionId && obj.sessionID) sessionId = obj.sessionID;
      if (obj.type === 'text') {
        const txt = obj.part?.text ?? obj.text ?? '';
        if (txt) chunks.push(txt);
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return { text: chunks.join('').trim(), sessionId };
}

export function runOpenCode(args, env = {}, extraEnv = {}, signal) {
  const bin = env.OPENCODE_BIN || process.env.OPENCODE_BIN || 'opencode';
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(signal ? { signal } : {}),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`opencode exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

function chamberAuthEnv(env) {
  if (!env.CH_PASSWORD) return {};
  return {
    OPENCODE_PASSWORD: env.CH_PASSWORD,
    OPENCODE_SERVER_PASSWORD: env.CH_PASSWORD,
  };
}

function isPortOpen(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => { sock.destroy(); resolve(false); });
  });
}

async function ensureChamberServer(env) {
  const rawUrl = env.CH_SERVER_URL;
  if (!rawUrl) return;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return;
  }
  const host = parsed.hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') return;
  const port = Number(parsed.port || 4096);
  if (await isPortOpen(host, port)) return;

  const bin = env.OPENCODE_BIN || process.env.OPENCODE_BIN || 'opencode';
  const outDir = path.join(env.CHAT_DIR, 'openchamber');
  await fs.mkdir(outDir, { recursive: true, mode: 0o700 });
    await fs.chmod(outDir, 0o700);
  const outFd = fsSync.openSync(path.join(outDir, 'server.log'), 'a', 0o600);
  fsSync.fchmodSync(outFd, 0o600);
  const child = spawn(bin, ['serve', '--hostname', host, '--port', String(port)], {
    detached: true,
    stdio: ['ignore', outFd, outFd],
    env: { ...process.env, ...chamberAuthEnv(env) },
  });
  child.unref();
  fsSync.closeSync(outFd);

  for (let i = 0; i < 20; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isPortOpen(host, port)) return;
  }
  throw new Error(`Timed out waiting for OpenChamber server on ${host}:${port}`);
}

async function savePrivate(file, contents) {
  const fd = await fs.open(file, 'w', 0o600);
  try {
    await fd.chmod(0o600);
    await fd.writeFile(contents, 'utf8');
  } finally { await fd.close(); }
}

export const adapter = {
  id: 'ch',
  name: 'OpenChamber',

  async send({ message, env, signal }) {
    if (!env.CH_SERVER_URL) {
      throw new Error(
        'CH_SERVER_URL is not set in ~/.config/chats/env. Run `chchat save --server <url>`.'
      );
    }
    await ensureChamberServer(env);
    const outDir = path.join(env.CHAT_DIR, 'openchamber');
    await fs.mkdir(outDir, { recursive: true, mode: 0o700 });
    await fs.chmod(outDir, 0o700);

    const args = ['run', '--server', env.CH_SERVER_URL];
    if (env.CH_SESSION_ID) args.push('--session', env.CH_SESSION_ID);
    args.push('--format', 'json', message);

    const { stdout } = await runOpenCode(args, env, chamberAuthEnv(env), signal);
    await savePrivate(path.join(outDir, 'response.ndjson'), stdout);

    const { text, sessionId } = parseOpenCodeNdjson(stdout);
    if (sessionId && !env.CH_SESSION_ID) {
      env.CH_SESSION_ID = sessionId;
    }
    if (!text) {
      throw new Error(`OpenChamber returned an empty response. Check ${path.join(outDir, 'response.ndjson')}`);
    }
    await savePrivate(path.join(outDir, 'response.md'), `${text}\n`);
    return text;
  },

  async createNew() {
    throw new Error('chchat new: create a session in OpenChamber and save it with `chchat save -c <session_id>`.');
  },

  async list({ type = 'conversation', env }) {
    if (!env.CH_SERVER_URL) {
      throw new Error('CH_SERVER_URL is not set in ~/.config/chats/env.');
    }
    await ensureChamberServer(env);
    const endpoint = type === 'project' || type === 'p' ? '/api/project' : '/api/session';
    const { stdout } = await runOpenCode(
      ['api', '--server', env.CH_SERVER_URL, 'GET', endpoint],
      env,
      chamberAuthEnv(env)
    );
    return stdout.trim();
  },
};
