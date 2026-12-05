import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startRoute, linkRoute, readRoutes, routesPaths, updateRouteTurn } from '../state/route-store.mjs';

const worker = fileURLToPath(new URL('./route-store.worker.mjs', import.meta.url));
async function isolated(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-connect-concurrent-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
function runWorker(mode, dir, marker, count, routeId = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, mode, dir, String(marker), String(count), routeId],
      { stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', chunk => { errors += chunk.toString(); });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() :
      reject(new Error('Worker ' + mode + '/' + marker + ' exited ' + code + ': ' + errors)));
  });
}
async function assertNoOrphans(dir) {
  const { bridgeDir } = routesPaths(dir);
  const entries = await readdir(bridgeDir);
  assert.ok(!entries.some(x => x.endsWith('.tmp') || x.endsWith('.lock')), entries.join(', '));
}
test('20 concurrent same-process route creations preserve every route and unique ID', async () =>
  isolated(async dir => {
    const created = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      startRoute({ chatDir: dir, sourceId: 'oc', targetIds: ['ch'],
        env: { OC_SESSION_ID: 'parallel-' + i } })));
    const store = await readRoutes(dir);
    assert.equal(created.length, 20);
    assert.equal(new Set(created.map(x => x.route_id)).size, 20);
    assert.equal(Object.keys(store.by_route).length, 20);
    for (const r of created) assert.equal(store.by_conversation[r.source_conversation_id], r.route_id);
    await assertNoOrphans(dir);
  }));
test('20 concurrent processes creating routes and links preserve all index and event records', async () =>
  isolated(async dir => {
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      runWorker(i % 2 ? 'create' : 'link', dir, i, 1)));
    const store = await readRoutes(dir);
    assert.equal(Object.keys(store.by_route).length, 20);
    assert.equal(Object.keys(store.by_conversation).length, 20);
    assert.equal(new Set(Object.keys(store.by_route)).size, 20);
    for (const [conv, routeId] of Object.entries(store.by_conversation)) {
      assert.equal(store.by_route[routeId].source_conversation_id, conv);
    }
    const log = await readFile(routesPaths(dir).logFile, 'utf8');
    assert.equal(log.trim().split('\n').length, 20);
    await assertNoOrphans(dir);
  }));
test('concurrent processes increment one route without losing state changes', async () =>
  isolated(async dir => {
    const route = await startRoute({ chatDir: dir, sourceId: 'oc', targetIds: ['ch'],
      env: { OC_SESSION_ID: 'shared-updates' } });
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      runWorker('update', dir, i, 10, route.route_id)));
    const store = await readRoutes(dir);
    assert.equal(store.by_route[route.route_id].total_turns, 80);
    assert.equal(store.by_route[route.route_id].last_turn_id, 'occhat');
    assert.equal(store.by_route[route.route_id].next_turn_id, 'chchat');
    assert.equal(store.by_route[route.route_id].status, 'active');
    const log = await readFile(routesPaths(dir).logFile, 'utf8');
    assert.equal(log.trim().split('\n').length, 81);
    await assertNoOrphans(dir);
  }));
test('in-process concurrent increments and source-id bindings are not overwritten', async () =>
  isolated(async dir => {
    const route = await linkRoute({ chatDir: dir, sourceId: 'ch', targetId: 'oc',
      conversationId: 'session-to-update' });
    await Promise.all(Array.from({ length: 45 }, () =>
      updateRouteTurn({ chatDir: dir, routeId: route.route_id, lastAgentId: 'oc' })));
    const store = await readRoutes(dir);
    assert.equal(store.by_route[route.route_id].total_turns, 45);
    assert.equal(store.by_conversation['session-to-update'], route.route_id);
    await assertNoOrphans(dir);
  }));

test('closeRoute by conversation serializes resolution and overlapping updates', async () =>
  isolated(async dir => {
    const route = await linkRoute({ chatDir: dir, sourceId: 'ch',
      targetId: 'oc', conversationId: 'close-shared' });
    await Promise.all([
      ...Array.from({ length: 30 }, () =>
        updateRouteTurn({ chatDir: dir, routeId: route.route_id, lastAgentId: 'oc' })),
      ...Array.from({ length: 10 }, () =>
        import('../state/route-store.mjs').then(m =>
          m.closeRoute({ chatDir: dir, routeIdOrConvId: 'close-shared' }))),
    ]);
    const store = await readRoutes(dir);
    assert.equal(store.by_route[route.route_id].total_turns, 30);
    assert.equal(store.by_conversation['close-shared'], route.route_id);
    await assertNoOrphans(dir);
  }));
