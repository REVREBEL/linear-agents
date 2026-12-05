import fs from 'node:fs/promises';
import path from 'node:path';

const AGENT_FOLDERS = {
  chatgbt: 'chatgbt',
  od: 'opendesign',
  ch: 'openchamber',
  oc: 'opencode',
};

function formatTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fileTimestamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export async function logAgent(chatDir, agentId, direction, body) {
  const folder = AGENT_FOLDERS[agentId] || agentId;
  const logFile = path.join(chatDir, folder, `${folder}.log`);
  await fs.mkdir(path.dirname(logFile), { recursive: true });
  const entry = `=== [${formatTimestamp()}] (${direction}) ===\n${body}\n\n`;
  await fs.appendFile(logFile, entry, 'utf8');
  return logFile;
}

export async function createTranscript(chatDir, routeDesc) {
  const bridgeDir = path.join(chatDir, 'bridge');
  await fs.mkdir(bridgeDir, { recursive: true });
  const file = path.join(bridgeDir, `transcript-${fileTimestamp()}.md`);
  const header = `# Agent Bridge Transcript (${new Date().toISOString()})\n> ${routeDesc}\n\n`;
  await fs.writeFile(file, header, 'utf8');
  return file;
}

export async function appendTranscript(file, heading, body) {
  const block = `## ${heading}\n\n${body}\n\n`;
  await fs.appendFile(file, block, 'utf8');
}
