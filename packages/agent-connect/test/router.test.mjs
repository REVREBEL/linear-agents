import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseOdNdjson } from '../adapters/opendesign.mjs';
import { parseOpenCodeNdjson } from '../adapters/openchamber.mjs';
import { resolveAgentId } from '../adapters/registry.mjs';
import { formatRoutedMessage, sanitizeForOpenDesign, stripControlTags } from '../router/sanitizer.mjs';
import { loadEnv, saveChatVar } from '../state/env-store.mjs';
import { closeRoute, formatTurns, getActiveWatchPlatforms, linkRoute, readRoutes, startRoute, updateRouteTurn } from '../state/route-store.mjs';
import { extractLastAssistantText, isSessionArchivedEvent, isTurnDoneEvent, parseSseDataLine } from '../router/event-watcher.mjs';

test('sanitizer neutralizes Open Design 409 triggers and strips od-done tags', () => {
  const input = '- [ ] Acceptance Criteria: Verification Checklist Verified <od-done status="ok"/>';
  const out = sanitizeForOpenDesign(input);
  assert.equal(out, '- Target Requirements: Validation Notes Confirmed');
  assert.equal(stripControlTags('Hello <od-done/>'), 'Hello');
});

test('registry resolves aliases cleanly', () => {
  assert.equal(resolveAgentId('chatgpt'), 'chatgbt');
  assert.equal(resolveAgentId('odchat'), 'od');
  assert.equal(resolveAgentId('openchamber'), 'ch');
  assert.equal(resolveAgentId('opencode'), 'oc');
  assert.throws(() => resolveAgentId('unknown'));
});

test('NDJSON parsers extract text deltas and session IDs', () => {
  const odStream = [
    JSON.stringify({ event: 'agent', data: { type: 'text_delta', delta: 'Hello ' } }),
    JSON.stringify({ event: 'agent', data: { type: 'text_delta', delta: 'World<od-done/>' } }),
  ].join('\n');
  assert.equal(parseOdNdjson(odStream), 'Hello World');

  const ocStream = [
    JSON.stringify({ type: 'step', sessionID: 'ses_123' }),
    JSON.stringify({ type: 'text', part: { text: 'From OpenCode' } }),
  ].join('\n');
  assert.deepEqual(parseOpenCodeNdjson(ocStream), { text: 'From OpenCode', sessionId: 'ses_123' });
});

test('env-store saves atomically and respects process.env override', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-connect-test-'));
  const envFile = path.join(tmpDir, 'env');
  await saveChatVar('OD_CONV_ID', 'conv-111', envFile);
  const loaded = await loadEnv(envFile);
  assert.equal(loaded.OD_CONV_ID, 'conv-111');

  process.env.OD_CONV_ID = 'conv-override';
  const overridden = await loadEnv(envFile);
  assert.equal(overridden.OD_CONV_ID, 'conv-override');
  delete process.env.OD_CONV_ID;
});

test('route-store logs route start, target_id, and turn transitions', async () => {
  const tmpChatDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-connect-routes-'));
  const route = await startRoute({
    chatDir: tmpChatDir,
    sourceId: 'chatgbt',
    targetIds: ['od'],
    env: { CHATGPT_UUID: 'uuid-123', CHATGPT_PROJECT_ID: 'proj-456' },
  });
  assert.equal(route.created_id, 'chatgpt');
  assert.equal(route.target_id, 'odchat');
  assert.equal(route.source_conversation_id, 'uuid-123');
  assert.equal(route.source_project_id, 'proj-456');
  assert.equal(formatTurns(route.total_turns), '00');
  assert.equal(route.last_turn_id, 'chatgpt');
  assert.equal(route.next_turn_id, 'odchat');

  const afterTurn = await updateRouteTurn({
    chatDir: tmpChatDir,
    routeId: route.route_id,
    lastAgentId: 'od',
    nextAgentId: null,
    status: 'completed',
  });
  assert.equal(formatTurns(afterTurn.total_turns), '01');
  assert.equal(afterTurn.last_turn_id, 'odchat');
  assert.equal(afterTurn.next_turn_id, null);
  assert.equal(afterTurn.status, 'completed');

  const store = await readRoutes(tmpChatDir);
  assert.equal(store.by_conversation['uuid-123'], route.route_id);
});

test('event-watcher parses SSE data lines and extracts last assistant text', () => {
  const evt = parseSseDataLine('data: {"type":"session.idle","data":{"sessionID":"ses_abc"}}');
  assert.equal(evt.type, 'session.idle');
  assert.equal(evt.data.sessionID, 'ses_abc');
  assert.equal(parseSseDataLine(': heartbeat'), null);

  const last = extractLastAssistantText({
    data: [
      { id: 'msg_1', type: 'idle' },
      {
        id: 'msg_2',
        type: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking...' },
          { type: 'text', text: 'Final answer' },
        ],
      },
    ],
  });
  assert.deepEqual(last, { id: 'msg_2', text: 'Final answer' });
  assert.equal(isSessionArchivedEvent({ type: 'session.deleted' }), true);
  assert.equal(isSessionArchivedEvent({ type: 'session.updated', properties: { info: { time: { archived: 123 } } } }), true);
  assert.equal(isSessionArchivedEvent({ type: 'session.idle' }), false);
  assert.equal(isTurnDoneEvent({ type: 'session.execution.succeeded', data: { sessionID: 'ses_1' } }), true);
  assert.equal(isTurnDoneEvent({ type: 'session.text.delta' }), false);
});

test('selective watcher only returns platforms with active routes', async () => {
  const tmpChatDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-connect-sel-'));
  assert.deepEqual([...(await getActiveWatchPlatforms(tmpChatDir))], []);

  const linked = await linkRoute({
    chatDir: tmpChatDir,
    sourceId: 'od',
    targetId: 'chatgbt',
    conversationId: 'conv-od-1',
    projectId: 'proj-od-1',
  });
  assert.deepEqual([...(await getActiveWatchPlatforms(tmpChatDir))], ['od']);

  await closeRoute({ chatDir: tmpChatDir, routeIdOrConvId: linked.route_id, status: 'archived' });
  assert.deepEqual([...(await getActiveWatchPlatforms(tmpChatDir))], []);
});

test('formatRoutedMessage prefixes routed replies without double-prefixing', () => {
  assert.equal(formatRoutedMessage('od', 'Done'), 'opendesign agent reply:\n\nDone');
  assert.equal(formatRoutedMessage('ch', 'Done'), 'openchamber agent reply:\n\nDone');
  assert.equal(formatRoutedMessage('oc', 'Done'), 'opencode agent reply:\n\nDone');
  assert.equal(formatRoutedMessage('chatgbt', 'Done'), 'chatgpt reply:\n\nDone');
  assert.equal(formatRoutedMessage('od', 'opendesign agent reply:\n\nDone'), 'opendesign agent reply:\n\nDone');
});
