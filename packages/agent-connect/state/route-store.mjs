import fs from 'node:fs/promises';
import path from 'node:path';

export const ROUTE_CMD_IDS = {
  chatgbt: 'chatgpt',
  od: 'odchat',
  ch: 'chchat',
  oc: 'occhat',
};

const CMD_TO_ADAPTER = {
  chatgpt: 'chatgbt',
  odchat: 'od',
  chchat: 'ch',
  occhat: 'oc',
};

export function toRouteCmdId(agentId) {
  return ROUTE_CMD_IDS[agentId] || agentId;
}

export function toAdapterId(cmdId) {
  return CMD_TO_ADAPTER[cmdId] || cmdId;
}

export function extractSourceIds(agentId, env) {
  switch (agentId) {
    case 'chatgbt':
      return {
        source_conversation_id: env.CHATGPT_UUID || '',
        source_project_id: env.CHATGPT_PROJECT_ID || '',
      };
    case 'od':
      return {
        source_conversation_id: env.OD_CONV_ID || '',
        source_project_id: env.OD_PROJECT_ID || '',
      };
    case 'ch':
      return {
        source_conversation_id: env.CH_SESSION_ID || '',
        source_project_id: env.CH_SERVER_URL || '',
      };
    case 'oc':
      return {
        source_conversation_id: env.OC_SESSION_ID || '',
        source_project_id: env.OC_XDG_DATA_HOME || env.OC_SERVER_URL || '',
      };
    default:
      return { source_conversation_id: '', source_project_id: '' };
  }
}

export function formatTurns(n) {
  return String(Math.max(0, Number(n) || 0)).padStart(2, '0');
}

export function routesPaths(chatDir) {
  const bridgeDir = path.join(chatDir, 'bridge');
  return {
    bridgeDir,
    indexFile: path.join(bridgeDir, 'routes.json'),
    logFile: path.join(bridgeDir, 'routes.jsonl'),
  };
}

export async function readRoutes(chatDir) {
  const { indexFile } = routesPaths(chatDir);
  try {
    const raw = await fs.readFile(indexFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { by_route: {}, by_conversation: {} };
  } catch (err) {
    if (err.code === 'ENOENT') return { by_route: {}, by_conversation: {} };
    throw err;
  }
}

async function writeRoutesAtomic(chatDir, store) {
  const { bridgeDir, indexFile } = routesPaths(chatDir);
  await fs.mkdir(bridgeDir, { recursive: true });
  const tmpFile = `${indexFile}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpFile, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmpFile, indexFile);
}

async function appendRouteEvent(chatDir, event) {
  const { bridgeDir, logFile } = routesPaths(chatDir);
  await fs.mkdir(bridgeDir, { recursive: true });
  await fs.appendFile(logFile, `${JSON.stringify(event)}\n`, { mode: 0o600 });
}

export async function startRoute({ chatDir, sourceId, targetIds = [], env }) {
  const now = new Date().toISOString();
  const created_id = toRouteCmdId(sourceId);
  const target_id = targetIds.length > 0 ? targetIds.map(toRouteCmdId).join(',') : null;
  const { source_conversation_id, source_project_id } = extractSourceIds(sourceId, env);
  const route_id = `rt_${Date.now()}_${(source_conversation_id || created_id).slice(0, 8)}`;

  const record = {
    route_id,
    source_conversation_id,
    source_project_id,
    created_id,
    target_id,
    total_turns: 0,
    last_turn_id: created_id,
    next_turn_id: targetIds.length > 0 ? toRouteCmdId(targetIds[0]) : null,
    status: 'active',
    created_at: now,
    updated_at: now,
  };

  const store = await readRoutes(chatDir);
  store.by_route[route_id] = record;
  if (source_conversation_id) {
    store.by_conversation[source_conversation_id] = route_id;
  }
  await writeRoutesAtomic(chatDir, store);
  await appendRouteEvent(chatDir, { event: 'route_start', ...record });
  return record;
}

export async function linkRoute({ chatDir, sourceId, targetId, conversationId, projectId = '' }) {
  const now = new Date().toISOString();
  const watchCmd = toRouteCmdId(sourceId);
  const targetCmd = toRouteCmdId(targetId);
  const route_id = `rt_${Date.now()}_${(conversationId || watchCmd).slice(0, 8)}`;

  const record = {
    route_id,
    source_conversation_id: conversationId,
    source_project_id: projectId,
    created_id: watchCmd,
    target_id: targetCmd,
    total_turns: 0,
    last_turn_id: targetCmd,
    next_turn_id: watchCmd,
    watch_platform: sourceId,
    status: 'active',
    created_at: now,
    updated_at: now,
  };

  const store = await readRoutes(chatDir);
  store.by_route[route_id] = record;
  if (conversationId) {
    store.by_conversation[conversationId] = route_id;
  }
  await writeRoutesAtomic(chatDir, store);
  await appendRouteEvent(chatDir, { event: 'route_link', ...record });
  return record;
}

export async function updateRouteTurn({ chatDir, routeId, lastAgentId, nextAgentId = null, status = 'active', increment = true, sourceId, env }) {
  const store = await readRoutes(chatDir);
  const record = store.by_route[routeId];
  if (!record) return null;

  if (!record.source_conversation_id && sourceId && env) {
    const { source_conversation_id } = extractSourceIds(sourceId, env);
    if (source_conversation_id) {
      record.source_conversation_id = source_conversation_id;
      store.by_conversation[source_conversation_id] = routeId;
    }
  }

  if (increment) record.total_turns += 1;
  if (lastAgentId) record.last_turn_id = toRouteCmdId(lastAgentId);
  record.next_turn_id = nextAgentId ? toRouteCmdId(nextAgentId) : null;
  record.status = status;
  record.updated_at = new Date().toISOString();

  await writeRoutesAtomic(chatDir, store);
  await appendRouteEvent(chatDir, {
    event: status === 'completed' || status === 'archived' ? 'route_end' : 'route_turn',
    route_id: routeId,
    total_turns: record.total_turns,
    last_turn_id: record.last_turn_id,
    next_turn_id: record.next_turn_id,
    status: record.status,
    updated_at: record.updated_at,
  });
  return record;
}

export async function closeRoute({ chatDir, routeIdOrConvId, status = 'completed' }) {
  const store = await readRoutes(chatDir);
  const routeId = store.by_route[routeIdOrConvId]
    ? routeIdOrConvId
    : store.by_conversation[routeIdOrConvId];
  if (!routeId) return null;
  return updateRouteTurn({
    chatDir,
    routeId,
    nextAgentId: null,
    status,
    increment: false,
  });
}

export async function getActiveWatchPlatforms(chatDir) {
  const store = await readRoutes(chatDir);
  const platforms = new Set();
  for (const r of Object.values(store.by_route || {})) {
    if (r?.status !== 'active') continue;
    const candidate = r.watch_platform || toAdapterId(r.next_turn_id || '');
    if (candidate === 'ch' || candidate === 'oc' || candidate === 'od') {
      platforms.add(candidate);
    }
  }
  return platforms;
}
