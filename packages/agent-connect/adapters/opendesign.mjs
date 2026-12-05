import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { sanitizeForOpenDesign, stripControlTags } from '../router/sanitizer.mjs';
import { saveChatVar } from '../state/env-store.mjs';

export class RotateNeededError extends Error {
  constructor(reason) {
    super(`OD_ROTATE_NEEDED: ${reason}`);
    this.name = 'RotateNeededError';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isSocketAlive(sockPath) {
  return new Promise((resolve) => {
    const sock = net.connect(sockPath);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => { sock.destroy(); resolve(false); });
  });
}

async function ensureDaemon(sockPath) {
  if (await isSocketAlive(sockPath)) return;
  await new Promise((resolve, reject) => {
    if (process.platform !== 'darwin') return reject(Error('Open Design daemon must be running on Linux; configure OD_DAEMON_URL'));
    const child = spawn('/usr/bin/open', ['-g', '-j', '/Applications/Open Design.app', '--args', '--headless', '--od-mcp-managed'], {
      stdio: 'ignore',
    });
    child.on('error', reject);
    child.on('close', () => resolve());
  });
  for (let i = 0; i < 15; i += 1) {
    await sleep(1000);
    if (await isSocketAlive(sockPath)) return;
  }
}

function requireOdVars(env) {
  for (const key of ['OD_DATA_DIR', 'OD_BIN', 'OD_CLI', ...(env.OD_DAEMON_URL ? [] : ['OD_SOCK_PATH'])]) {
    if (!env[key]) throw new Error(`${key} is not set in ~/.config/chats/env`);
  }
}

function buildDaemonEnv(env) {
  return {
    ...process.env,
    ...(process.platform === 'darwin' ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    OD_DATA_DIR: env.OD_DATA_DIR,
    ...(process.platform === 'darwin' ? {
      OD_SIDECAR_CLIENT_ENDPOINT: env.OD_SOCK_PATH,
      OD_MCP_BOOTSTRAP_COMMAND: '/usr/bin/open',
      OD_MCP_BOOTSTRAP_ARGS: '["-g","-j","/Applications/Open Design.app","--args","--headless","--od-mcp-managed"]',
    } : {}),
  };
}

export function discoverSidecarUrl() {
  return new Promise((resolve) => {
    const ps = spawn('/bin/ps', ['-axo', 'pid=,command='], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    ps.stdout.on('data', (d) => { out += d.toString(); });
    ps.on('close', () => {
      const pids = out
        .split(/\r?\n/)
        .filter((l) => l.includes('daemon-sidecar.mjs'))
        .map((l) => l.trim().split(/\s+/)[0])
        .filter(Boolean);
      if (pids.length === 0) return resolve('');
      const lsof = spawn('/usr/sbin/lsof', ['-nP', '-a', '-p', pids[0], '-iTCP', '-sTCP:LISTEN', '-Fn'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let lout = '';
      lsof.stdout.on('data', (d) => { lout += d.toString(); });
      lsof.on('close', () => {
        const m = lout.match(/n127\.0\.0\.1:(\d+)/);
        resolve(m ? `http://127.0.0.1:${m[1]}` : '');
      });
    });
  });
}

function runDaemon(args, env, daemonUrl = '', signal) {
  return new Promise((resolve) => {
    const finalArgs = daemonUrl ? [...args, '--daemon-url', daemonUrl] : args;
    const child = spawn(env.OD_BIN, [env.OD_CLI, ...finalArgs], {
      env: buildDaemonEnv(env),
      ...(signal ? { signal } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', () => resolve({ code: 1, stdout, stderr: 'OD_ABORT_OR_SPAWN_FAILED' }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

export function parseOdNdjson(ndjson) {
  const chunks = [];
  for (const line of String(ndjson ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj.event === 'agent' && obj.data?.type === 'text_delta' && typeof obj.data.delta === 'string') {
        chunks.push(obj.data.delta);
      }
    } catch {
      // ignore non-JSON lines
    }
  }
  return stripControlTags(chunks.join(''));
}

async function savePrivate(file, contents) {
  const fd = await fs.open(file, 'w', 0o600);
  try {
    await fd.chmod(0o600);
    await fd.writeFile(contents, 'utf8');
  } finally { await fd.close(); }
}

export const adapter = {
  id: 'od',
  name: 'Open Design',

  async send({ message, env, logger, signal, noAmbiguousRetry = false }) {
    requireOdVars(env);
    const sanitized = sanitizeForOpenDesign(message);
    const outDir = path.join(env.CHAT_DIR, 'opendesign');
    await fs.mkdir(outDir, { recursive: true, mode: 0o700 });
    await fs.chmod(outDir, 0o700);

    const args = ['run', 'start'];
    if (env.OD_PROJECT_ID) args.push('--project', env.OD_PROJECT_ID);
    if (env.OD_CONV_ID) args.push('--conversation', env.OD_CONV_ID);
    args.push('--message', sanitized, '--follow', '--json');

    const maxRetries = Number(process.env.OD_MAX_RETRIES || 30);
    const retryDelay = Number(process.env.OD_RETRY_DELAY || 10) * 1000;

    let lastOut = { code: 1, stdout: '', stderr: '' };
    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      if (!env.OD_DAEMON_URL) await ensureDaemon(env.OD_SOCK_PATH);
      const daemonUrl = env.OD_DAEMON_URL || await discoverSidecarUrl();
      lastOut = await runDaemon(args, env, daemonUrl, signal);
      const combined = `${lastOut.stderr}\n${lastOut.stdout}`;

      if (/Input tokens exceed the model context limit|STRATEGY_HANDOFF_PREPARATION_FAILED/.test(combined)) {
        throw new RotateNeededError('context limit or handoff guard triggered');
      }
      if (lastOut.code === 0) break;

      if (noAmbiguousRetry && /RUN_IN_PROGRESS|ECONNREFUSED|ECONNRESET/.test(combined)) {
        throw Error('OD_AMBIGUOUS_PROVIDER_OUTCOME');
      }
      if (/RUN_IN_PROGRESS|ECONNREFUSED|ECONNRESET/.test(combined)) {
        logger?.info(`Open Design busy or restarting; waiting ${retryDelay / 1000}s (attempt ${attempt}/${maxRetries})...`);
        await sleep(retryDelay);
        continue;
      }
      throw new Error(`Open Design failed (exit ${lastOut.code}): ${lastOut.stderr.trim() || lastOut.stdout.trim()}`);
    }

    if (lastOut.code !== 0) {
      throw new Error('Timed out waiting for Open Design daemon.');
    }

    await savePrivate(path.join(outDir, 'response.ndjson'), lastOut.stdout);
    const clean = parseOdNdjson(lastOut.stdout);
    if (!clean) {
      throw new Error(`Open Design returned an empty response. Check ${path.join(outDir, 'response.ndjson')}`);
    }
    await savePrivate(path.join(outDir, 'response.md'), `${clean}\n`);
    return clean;
  },

  async createNew({ env }) {
    requireOdVars(env);
    if (!env.OD_PROJECT_ID) {
      throw new Error('OD_PROJECT_ID is not set in ~/.config/chats/env');
    }
    if (!env.OD_DAEMON_URL) await ensureDaemon(env.OD_SOCK_PATH);
    const daemonUrl = env.OD_DAEMON_URL || await discoverSidecarUrl();
    const res = await runDaemon(['chat', 'new', '--project', env.OD_PROJECT_ID, '--json'], env, daemonUrl);
    const match = `${res.stdout}\n${res.stderr}`.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (!match) {
      throw new Error(`Could not parse new Open Design conversation ID: ${res.stdout || res.stderr}`);
    }
    const newId = match[0];
    await saveChatVar('OD_CONV_ID', newId);
    env.OD_CONV_ID = newId;
    return newId;
  },

  async list({ type = 'conversation', env }) {
    const daemonUrl = env.OD_DAEMON_URL || await discoverSidecarUrl();
    if (!daemonUrl) {
      throw new Error('Open Design sidecar daemon not found on loopback; launch Open Design first.');
    }
    if (type === 'project' || type === 'p') {
      const res = await fetch(`${daemonUrl}/api/projects`);
      return res.text();
    }
    if (!env.OD_PROJECT_ID) {
      throw new Error('OD_PROJECT_ID is not set in ~/.config/chats/env');
    }
    const res = await fetch(`${daemonUrl}/api/projects/${encodeURIComponent(env.OD_PROJECT_ID)}/conversations`);
    return res.text();
  },
};
