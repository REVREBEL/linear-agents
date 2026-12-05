import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CHAT_DIR = path.join(os.homedir(), '.config', 'chats');

const KNOWN_KEYS = [
  'CHAT_DIR',
  'CHATGPT_UUID',
  'CHATGPT_PROJECT_ID',
  'CHATGPT_CLI_DIR',
  'CHATGPT_TRANSPORT',
  'AGENT_CONNECT_SSH_HOST',
  'AGENT_CONNECT_REMOTE_NODE',
  'AGENT_CONNECT_REMOTE_ENTRY',
  'OD_DAEMON_URL',
  'OD_PROJECT_ID',
  'OD_CONV_ID',
  'OD_DATA_DIR',
  'OD_SOCK_PATH',
  'OD_BIN',
  'OD_CLI',
  'CH_SESSION_ID',
  'CH_SERVER_URL',
  'CH_PASSWORD',
  'OC_SESSION_ID',
  'OC_SERVER_URL',
  'OC_XDG_DATA_HOME',
  'OPENCODE_BIN',
];

export function resolveEnvFile(chatDir = process.env.CHAT_DIR || DEFAULT_CHAT_DIR) {
  return path.join(chatDir, 'env');
}

export function parseEnvContent(raw) {
  const parsed = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (key) parsed[key] = val;
  }
  return parsed;
}

export async function loadEnv(customEnvFile) {
  const chatDir = process.env.CHAT_DIR || DEFAULT_CHAT_DIR;
  const envFile = customEnvFile || resolveEnvFile(chatDir);

  let fileVars = {};
  try {
    const raw = await fs.readFile(envFile, 'utf8');
    fileVars = parseEnvContent(raw);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  const merged = { ...fileVars };
  for (const key of new Set([...KNOWN_KEYS, ...Object.keys(fileVars)])) {
    if (process.env[key] !== undefined && process.env[key] !== '') {
      merged[key] = process.env[key];
    } else if (merged[key] === undefined) {
      merged[key] = '';
    }
  }

  if (!merged.CHAT_DIR) merged.CHAT_DIR = chatDir;
  return merged;
}

export async function saveChatVar(key, value, customEnvFile) {
  const chatDir = process.env.CHAT_DIR || DEFAULT_CHAT_DIR;
  const envFile = customEnvFile || resolveEnvFile(chatDir);
  await fs.mkdir(path.dirname(envFile), { recursive: true });

  let lines = [];
  try {
    const raw = await fs.readFile(envFile, 'utf8');
    lines = raw.split(/\r?\n/);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  let updated = false;
  const nextLines = lines.map((line) => {
    if (line.match(new RegExp(`^${key}=`))) {
      updated = true;
      return `${key}=${value}`;
    }
    return line;
  });

  if (!updated) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== '') {
      nextLines.push('');
    }
    nextLines.push(`${key}=${value}`);
  }

  const content = nextLines.join('\n').replace(/\n*$/, '\n');
  const tmpFile = `${envFile}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpFile, content, { mode: 0o600 });
  await fs.rename(tmpFile, envFile);
  process.env[key] = value;
  return envFile;
}
