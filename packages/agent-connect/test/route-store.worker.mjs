import { startRoute, linkRoute, updateRouteTurn } from '../state/route-store.mjs';
const [mode, chatDir, marker, countRaw, routeId] = process.argv.slice(2);
const count = Number(countRaw);
for (let i = 0; i < count; i++) {
  if (mode === 'create') {
    await startRoute({ chatDir, sourceId: 'oc', targetIds: ['ch'],
      env: { OC_SESSION_ID: 'cross-' + marker + '-' + i } });
  } else if (mode === 'link') {
    await linkRoute({ chatDir, sourceId: 'ch', targetId: 'oc',
      conversationId: 'link-' + marker + '-' + i });
  } else if (mode === 'update') {
    await updateRouteTurn({ chatDir, routeId, lastAgentId: 'oc', nextAgentId: 'ch' });
  } else {
    throw new Error('Unknown worker mode');
  }
}
