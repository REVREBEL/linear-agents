import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { remoteCall, remoteArgs, validateSshConfig } from '../transport/ssh-client.mjs';

const env = {
  AGENT_CONNECT_SSH_HOST: 'macos',
  AGENT_CONNECT_REMOTE_NODE: '/usr/local/bin/node',
  AGENT_CONNECT_REMOTE_ENTRY: '/Users/example/.local/share/agent-connect/transport/ssh-receiver.mjs',
};
test('SSH transport pins host, executable and remote endpoint', () => {
  assert.deepEqual(validateSshConfig(env), {
    host: 'macos', node: '/usr/local/bin/node', entry: env.AGENT_CONNECT_REMOTE_ENTRY,
  });
  assert.equal(remoteArgs(env)[0], '-T');
  assert.throws(() => remoteArgs({ ...env, AGENT_CONNECT_SSH_HOST: '-evil' }));
  assert.throws(() => remoteArgs({ ...env, AGENT_CONNECT_REMOTE_ENTRY: '/tmp/foo;evil' }));
  assert.throws(() => remoteArgs({ ...env, AGENT_CONNECT_REMOTE_NODE: '../node' }));
});
test('SSH transport validates correlation and bounds input before launch', async () => {
  await assert.rejects(remoteCall({ env, operation: 'send', message: '' }), /Invalid remote message/);
  await assert.rejects(remoteCall({ env, operation: 'exec', message: 'hey' }), /Unsupported/);
  await assert.rejects(remoteCall({ env, operation: 'ping', requestId: 'not-an-id' }), /correlation/);
});
function fakeSpawn({ wrongId = false, error = '' } = {}) {
  return (command, args) => {
    assert.equal(command, 'ssh');
    assert.equal(args[0], '-T');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { on() {}, end(payload) {
      const request = JSON.parse(payload);
      queueMicrotask(() => {
        const response = { ok: true, requestId: wrongId ? '00000000-0000-0000-0000-000000000000' : request.requestId, text: 'Reply' };
        child.stdout.emit('data', JSON.stringify(response));
        if (error) child.stderr.emit('data', error);
        child.emit('close', error ? 1 : 0);
      });
    } };
    return child;
  };
}
test('SSH transport requires an explicit conversation to avoid Mac default-thread crossover', async () => {
  await assert.rejects(remoteCall({ env, operation: 'send', message: 'hello' }), /Pinned remote/);
});
test('SSH transport returns only matching acknowledged replies', async () => {
  const conversationId = '11111111-2222-3333-4444-555555555555';
  const response = await remoteCall({ env, operation: 'send', conversationId, message: 'hello', spawnImpl: fakeSpawn() });
  assert.equal(response.text, 'Reply');
  await assert.rejects(remoteCall({ env, operation: 'send', message: 'hello', conversationId, spawnImpl: fakeSpawn({wrongId:true}) }), /rejected/);
  await assert.rejects(remoteCall({ env, operation: 'send', message: 'hello', conversationId, spawnImpl: fakeSpawn({error:'connection lost'}) }), /transport failed/);
});

test('SSH request validates escaped serialized envelope size before spawning', async () => {
  await assert.rejects(remoteCall({
    env, operation: 'send', conversationId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    message: 'x' + '\n'.repeat(11000),
    spawnImpl: () => { throw new Error('Should not launch'); },
  }), /Serialized SSH request too large/);
});

test('read-only SSH lookup uses the same correlation ID without invoking a model', async () => {
  const conversationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const response = await remoteCall({
    env, operation: 'lookup', conversationId,
    requestId: '11111111-2222-4333-8444-555555555555',
    message: 'recover prior result', spawnImpl: fakeSpawn(),
  });
  assert.equal(response.text, 'Reply');
});
