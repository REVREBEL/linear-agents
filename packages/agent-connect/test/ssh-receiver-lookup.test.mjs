import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const entry = fileURLToPath(new URL('../transport/ssh-receiver.mjs', import.meta.url));
const message = 'Recover the acknowledged ChatGPT response';
const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const requestId = '11111111-2222-4333-8444-555555555555';
function receiver(home, id = requestId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify({
      version: 1, operation: 'lookup', message, conversationId, requestId: id,
    }) + '\n');
  });
}
test('read-only receiver lookup reuses acknowledged receipt without launching a model', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agent-receiver-test-'));
  try {
    const claim = path.join(home, '.config/chats/bridge/remote-requests', requestId);
    await mkdir(claim, { recursive: true, mode: 0o700 });
    const reply = { ok: true, requestId, text: 'prior verified response' };
    const digest = createHash('sha256').update(JSON.stringify([message, conversationId])).digest('hex');
    await writeFile(path.join(claim, 'result.json'), JSON.stringify({ digest, reply }),
      { mode: 0o600 });
    const found = await receiver(home);
    assert.equal(found.code, 0, found.stderr);
    assert.deepEqual(JSON.parse(found.stdout), reply);
    const missing = await receiver(home, '22222222-3333-4444-8555-666666666666');
    assert.notEqual(missing.code, 0);
    assert.match(missing.stderr, /REMOTE_RESULT_NOT_YET_AVAILABLE/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
