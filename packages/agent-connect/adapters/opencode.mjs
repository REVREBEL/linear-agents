import fs from 'node:fs/promises';
import path from 'node:path';
import { parseOpenCodeNdjson, runOpenCode } from './openchamber.mjs';

async function savePrivate(file, contents) {
  const fd = await fs.open(file, 'w', 0o600);
  try {
    await fd.chmod(0o600);
    await fd.writeFile(contents, 'utf8');
  } finally { await fd.close(); }
}

export const adapter = {
  id: 'oc',
  name: 'OpenCode',

  async send({ message, env, signal }) {
    const outDir = path.join(env.CHAT_DIR, 'opencode');
    await fs.mkdir(outDir, { recursive: true, mode: 0o700 });
    await fs.chmod(outDir, 0o700);

    const args = ['run'];
    if (env.OC_SERVER_URL) args.push('--server', env.OC_SERVER_URL);
    if (env.OC_SESSION_ID) args.push('--session', env.OC_SESSION_ID);
    args.push('--format', 'json', message);

    const extraEnv = {};
    if (env.OC_XDG_DATA_HOME) extraEnv.XDG_DATA_HOME = env.OC_XDG_DATA_HOME;

    const { stdout } = await runOpenCode(args, env, extraEnv, signal);
    await savePrivate(path.join(outDir, 'response.ndjson'), stdout);

    const { text, sessionId } = parseOpenCodeNdjson(stdout);
    if (sessionId && !env.OC_SESSION_ID) {
      env.OC_SESSION_ID = sessionId;
    }
    if (!text) {
      throw new Error(`OpenCode returned an empty response. Check ${path.join(outDir, 'response.ndjson')}`);
    }
    await savePrivate(path.join(outDir, 'response.md'), `${text}\n`);
    return text;
  },

  async createNew() {
    throw new Error('occhat new: start a session in OpenCode and save it with `occhat save -c <session_id>`.');
  },

  async list({ type = 'conversation', env }) {
    const endpoint = type === 'project' || type === 'p' ? '/api/project' : '/api/session';
    const args = ['api'];
    if (env.OC_SERVER_URL) args.push('--server', env.OC_SERVER_URL);
    args.push('GET', endpoint);
    const extraEnv = {};
    if (env.OC_XDG_DATA_HOME) extraEnv.XDG_DATA_HOME = env.OC_XDG_DATA_HOME;
    const { stdout } = await runOpenCode(args, env, extraEnv);
    return stdout.trim();
  },
};
