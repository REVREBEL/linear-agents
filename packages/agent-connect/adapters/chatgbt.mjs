import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { stripControlTags } from '../router/sanitizer.mjs';

function runPython(pyBin, repoDir, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(pyBin, args, {
      cwd: repoDir,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`chatgpt-cli exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
      }
    });
  });
}

export const adapter = {
  id: 'chatgbt',
  name: 'ChatGPT',

  async send({ message, env }) {
    const repoDir = env.CHATGPT_CLI_DIR;
    if (!repoDir) {
      throw new Error('CHATGPT_CLI_DIR is not set in ~/.config/chats/env');
    }
    const pyBin = path.join(repoDir, '.venv', 'bin', 'python3');
    await fs.access(pyBin).catch(() => {
      throw new Error(`chatgpt-cli Python venv not found at ${pyBin}`);
    });
    const clean = stripControlTags(message);
    const args = ['scripts/run.py', 'chatgpt.py'];
    const rawUuid = String(env.CHATGPT_UUID || '').trim();
    const uuidMatch = rawUuid.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    const chatUuid = uuidMatch ? uuidMatch[0] : rawUuid;
    if (chatUuid) {
      args.push('--continue-chat', chatUuid);
    }
    args.push(`--prompt=${clean}`, '--mode', 'api', '--raw');
    return runPython(pyBin, repoDir, args);
  },

  async createNew() {
    throw new Error('chatgbt new: start a new chat in chatgpt-cli and save its UUID with `chatgbt save -c <uuid>`.');
  },

  async list() {
    return [];
  },
};
