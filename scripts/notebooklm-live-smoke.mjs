// Run only inside a real, authorized Agent Bridge job. No minting or direct upstream fallback.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import readline from 'node:readline';

const token = process.env.NOTEBOOKLM_MCP_TOKEN;
if (!token || !process.argv[2]) {
  console.error('Requires a Bridge-issued NotebookLM capability and a smoke fixture JSON path.');
  process.exit(2);
}

const fixture = JSON.parse(await readFile(process.argv[2], 'utf8'));
for (const field of ['notebook', 'conversation', 'source', 'question', 'expected', 'followup', 'followupExpected']) {
  assert.equal(typeof fixture[field], 'string', 'Invalid fixture field: ' + field);
  assert.ok(fixture[field].trim(), 'Empty fixture field: ' + field);
}

const client = spawn(process.execPath, [
  '/opt/services/notebooklm-relay/notebooklm-stdio-client.mjs',
], {
  env: { NOTEBOOKLM_MCP_TOKEN: token },
  stdio: ['pipe', 'pipe', 'inherit'],
});
const lines = readline.createInterface({ input: client.stdout });
let nextId = 0;
const pending = new Map();

lines.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const operation = pending.get(message?.id);
  if (!operation) return;
  clearTimeout(operation.timer);
  pending.delete(message.id);
  if (message.error) operation.reject(Error('NotebookLM RPC failed: ' + message.error.code));
  else operation.resolve(message.result);
});
function failPending(error) {
  for (const operation of pending.values()) {
    clearTimeout(operation.timer);
    operation.reject(error);
  }
  pending.clear();
}
client.on('error', failPending);
client.on('exit', () => failPending(Error('NotebookLM MCP adapter exited')));
client.stdin.on('error', failPending);

function request(method, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(Error('NotebookLM RPC timed out: ' + method));
    }, 195000);
    pending.set(id, { resolve, reject, timer });
    client.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
function notify(method) {
  client.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
}
async function call(name, args) {
  const result = await request('tools/call', { name, arguments: args });
  assert.ok(result && !result.isError, 'Tool failed: ' + name);
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}
function verifyAnswer(result, expected) {
  assert.equal(result.notebook_id, fixture.notebook);
  assert.equal(result.conversation_id, fixture.conversation);
  assert.ok(typeof result.answer === 'string' && result.answer.toLowerCase().includes(expected.toLowerCase()), 'Expected grounded answer absent');
  assert.ok(Array.isArray(result.references), 'References absent');
  const references = result.references.filter(ref => ref.source_id === fixture.source);
  assert.ok(references.length, 'Expected source citation absent');
  return { answer: result.answer, conversation_id: result.conversation_id, references };
}

try {
  const init = await request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'abr133-live-smoke', version: '1' },
  });
  assert.equal(init.protocolVersion, '2025-06-18');
  notify('notifications/initialized');
  const catalog = await request('tools/list');
  for (const name of ['notebook_list', 'notebook_describe', 'chat_ask']) {
    assert.ok(catalog.tools.some(tool => tool.name === name), 'Approved tool absent: ' + name);
  }
  const discovery = await call('notebook_list', {});
  assert.ok(discovery.notebooks.some(notebook => notebook.id === fixture.notebook), 'Test notebook not in scope');
  const selected = await call('notebook_describe', { notebook: fixture.notebook });
  assert.equal(selected.notebook_id ?? selected.id, fixture.notebook);
  const common = { notebook: fixture.notebook, conversation_id: fixture.conversation, references: 'full' };
  const first = await call('chat_ask', { ...common, question: fixture.question });
  const firstEvidence = verifyAnswer(first, fixture.expected);
  const followup = await call('chat_ask', { ...common, question: fixture.followup, history: 1 });
  const followupEvidence = verifyAnswer(followup, fixture.followupExpected);
  assert.ok(followup.history?.some(turn => turn.question === fixture.question), 'Prior question not returned in conversation history');
  console.log(JSON.stringify({
    status: 'passed', notebook_id: fixture.notebook, source_id: fixture.source,
    first: firstEvidence, followup: followupEvidence,
  }, null, 2));
} catch (error) {
  console.error('NotebookLM smoke failed:', error.message);
  process.exitCode = 1;
} finally {
  client.stdin.end();
  const timeout = setTimeout(() => client.kill(), 6000);
  timeout.unref();
  client.once('exit', () => clearTimeout(timeout));
}
