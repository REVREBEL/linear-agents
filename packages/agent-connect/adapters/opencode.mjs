import fs from 'node:fs/promises';
import path from 'node:path';
import { parseOpenCodeNdjson, runOpenCode } from './openchamber.mjs';

export const adapter = {
  id: 'oc',
  name: 'OpenCode',

  async send({ message, env }) {
    const outDir = path.join(env.CHAT_DIR, 'opencode');
    await fs.mkdir(outDir, { recursive: true });

    const args = ['run'];
    if (env.OC_SERVER_URL) args.push('--server', env.OC_SERVER_URL);
    if (env.OC_SESSION_ID) args.push('--session', env.OC_SESSION_ID);
    args.push('--format', 'json', message);

    const extraEnv = {};
    if (env.OC_XDG_DATA_HOME) extraEnv.XDG_DATA_HOME = env.OC_XDG_DATA_HOME;

    const { stdout } = await runOpenCode(args, env, extraEnv);
    await fs.writeFile(path.join(outDir, 'response.ndjson'), stdout, 'utf8');

    const { text, sessionId } = parseOpenCodeNdjson(stdout);
    if (sessionId && !env.OC_SESSION_ID) {
      env.OC_SESSION_ID = sessionId;
    }
    if (!text) {
      throw new Error(`OpenCode returned an empty response. Check ${path.join(outDir, 'response.ndjson')}`);
    }
    await fs.writeFile(path.join(outDir, 'response.md'), `${text}\n`, 'utf8');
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
