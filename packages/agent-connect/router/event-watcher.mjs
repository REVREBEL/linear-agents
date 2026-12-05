import { spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverSidecarUrl, parseOdNdjson } from '../adapters/opendesign.mjs';
import { getAdapter } from '../adapters/registry.mjs';
import { formatRoutedMessage } from './sanitizer.mjs';
import { loadEnv } from '../state/env-store.mjs';
import { logAgent } from '../state/ledger.mjs';
import {
  closeRoute,
  getActiveWatchPlatforms,
  readRoutes,
  routesPaths,
  toRouteCmdId,
  updateRouteTurn,
} from '../state/route-store.mjs';

export function extractLastAssistantText(payload) {
  const list = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const msg = list.find((m) => m?.type === 'assistant' && Array.isArray(m.content));
  if (!msg) return { id: '', text: '' };
  const text = msg.content
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
  return { id: msg.id || '', text };
}

export function parseSseDataLine(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.startsWith('data:')) return null;
  const raw = trimmed.slice(5).trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function isTurnDoneEvent(evt) {
  const evtType = evt?.type || '';
  return (
    evtType === 'session.execution.succeeded' ||
    evtType === 'session.idle' ||
    (evtType === 'session.status' && evt?.properties?.status?.type === 'idle') ||
    (evtType === 'message.updated' && evt?.data?.type === 'idle')
  );
}

export function isSessionArchivedEvent(evt) {
  const evtType = evt?.type || '';
  if (evtType === 'session.deleted') return true;
  if (evtType === 'session.updated') {
    const info = evt?.properties?.info || evt?.data || {};
    return Boolean(info?.time?.archived || info?.archived);
  }
  return false;
}

async function resolveOcServer(env) {
  if (env.OC_SERVER_URL) {
    return { url: env.OC_SERVER_URL, password: process.env.OPENCODE_PASSWORD || '' };
  }
  try {
    const raw = await fs.readFile(path.join(os.homedir(), '.local/state/opencode/service.json'), 'utf8');
    const svc = JSON.parse(raw);
    return { url: svc.url || '', password: svc.password || '' };
  } catch {
    return { url: '', password: '' };
  }
}

function authHeader(password) {
  if (!password) return {};
  const token = Buffer.from(`opencode:${password}`).toString('base64');
  return { Authorization: `Basic ${token}` };
}

async function fetchLastMessage(baseUrl, password, sessionId) {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/api/session/${encodeURIComponent(sessionId)}/message`, {
    headers: { Accept: 'application/json', ...authHeader(password) },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching last message for ${sessionId}`);
  const json = await res.json();
  return extractLastAssistantText(json);
}

const dispatchedIds = new Set();
const activeConversations = new Set();
const STOP_PHRASE = process.env.STOP_PHRASE || 'ACCEPTED';

function pinConversationEnv(env, agentId, conversationId) {
  const pinned = { ...env };
  if (!conversationId) return pinned;
  if (agentId === 'ch') pinned.CH_SESSION_ID = conversationId;
  else if (agentId === 'oc') pinned.OC_SESSION_ID = conversationId;
  else if (agentId === 'od') pinned.OD_CONV_ID = conversationId;
  else if (agentId === 'chatgbt') pinned.CHATGPT_UUID = conversationId;
  return pinned;
}

async function handleTurnFinished({ agentId, conversationId, messageId, text, env, logger }) {
  if (!conversationId || !text) return;
  const dedupKey = `${agentId}:${conversationId}:${messageId || text.slice(0, 64)}`;
  if (dispatchedIds.has(dedupKey) || activeConversations.has(conversationId)) return;

  const freshEnv = pinConversationEnv(await loadEnv(), agentId, conversationId);
  const store = await readRoutes(freshEnv.CHAT_DIR);
  const routeId = store.by_conversation?.[conversationId];
  if (!routeId) return;
  const route = store.by_route?.[routeId];
  if (!route || route.status !== 'active' || !route.target_id) return;

  const targetCmd = route.target_id.split(',')[0];
  if (!targetCmd || targetCmd === toRouteCmdId(agentId)) return;

  dispatchedIds.add(dedupKey);
  activeConversations.add(conversationId);

  try {
    let currentAgentId = agentId;
    let currentText = text;
    const sourceAdapter = getAdapter(agentId);
    const targetAdapter = getAdapter(targetCmd);

    while (true) {
      if (STOP_PHRASE && currentText.includes(STOP_PHRASE)) {
        await updateRouteTurn({
          chatDir: freshEnv.CHAT_DIR,
          routeId,
          lastAgentId: currentAgentId,
          nextAgentId: null,
          status: 'completed',
          sourceId: agentId,
          env: freshEnv,
        });
        logger.info(`[watch] Stop phrase '${STOP_PHRASE}' detected from ${toRouteCmdId(currentAgentId)}. Route ${routeId} completed.`);
        break;
      }

      const outboundToTarget = formatRoutedMessage(currentAgentId, currentText);
      logger.info(`[watch] ${toRouteCmdId(currentAgentId)} (${conversationId}) finished -> routing to ${targetCmd}`);
      await logAgent(freshEnv.CHAT_DIR, currentAgentId, 'OUT (event)', currentText);
      await logAgent(freshEnv.CHAT_DIR, targetAdapter.id, `IN (event from ${toRouteCmdId(currentAgentId)})`, outboundToTarget);

      const reply = await targetAdapter.send({ message: outboundToTarget, env: freshEnv, logger });
      await logAgent(freshEnv.CHAT_DIR, targetAdapter.id, 'OUT', reply);
      logger.info(`[watch] ${targetCmd} replied (${reply.length} chars).`);

      if (STOP_PHRASE && reply.includes(STOP_PHRASE)) {
        await updateRouteTurn({
          chatDir: freshEnv.CHAT_DIR,
          routeId,
          lastAgentId: targetAdapter.id,
          nextAgentId: null,
          status: 'completed',
          sourceId: agentId,
          env: freshEnv,
        });
        logger.info(`[watch] Stop phrase '${STOP_PHRASE}' detected from ${targetCmd}. Route ${routeId} completed.`);
        break;
      }

      // Check route is still active before sending reply back to source agent
      const latestStore = await readRoutes(freshEnv.CHAT_DIR);
      if (latestStore.by_route?.[routeId]?.status !== 'active') break;

      await updateRouteTurn({
        chatDir: freshEnv.CHAT_DIR,
        routeId,
        lastAgentId: targetAdapter.id,
        nextAgentId: sourceAdapter.id,
        status: 'active',
        sourceId: agentId,
        env: freshEnv,
      });

      const outboundToSource = formatRoutedMessage(targetAdapter.id, reply);
      logger.info(`[watch] Routing ${targetCmd} reply back to ${toRouteCmdId(sourceAdapter.id)} (${conversationId})...`);
      await logAgent(freshEnv.CHAT_DIR, sourceAdapter.id, `IN (from ${targetCmd})`, outboundToSource);
      const nextReply = await sourceAdapter.send({ message: outboundToSource, env: freshEnv, logger });
      await logAgent(freshEnv.CHAT_DIR, sourceAdapter.id, 'OUT', nextReply);

      dispatchedIds.add(`${sourceAdapter.id}:${conversationId}:${nextReply.slice(0, 64)}`);
      await updateRouteTurn({
        chatDir: freshEnv.CHAT_DIR,
        routeId,
        lastAgentId: sourceAdapter.id,
        nextAgentId: targetAdapter.id,
        status: 'active',
        sourceId: agentId,
        env: freshEnv,
      });

      currentAgentId = sourceAdapter.id;
      currentText = nextReply;
    }
  } finally {
    activeConversations.delete(conversationId);
  }
}

async function watchSseServer({ agentId, baseUrl, password, env, logger, signal }) {
  if (!baseUrl) {
    logger.warn(`[watch] Skipping ${agentId}: server URL not configured.`);
    return;
  }
  const url = `${baseUrl.replace(/\/$/, '')}/api/event`;
  logger.info(`[watch] Listening to ${agentId} SSE at ${url}`);

  while (!signal.aborted) {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'text/event-stream', ...authHeader(password) },
        signal,
      });
      if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const evt = parseSseDataLine(line);
          if (!evt) continue;
          const evtType = evt.type || '';
          const sessionId =
            evt.data?.sessionID ||
            evt.data?.sessionId ||
            evt.properties?.sessionID ||
            evt.properties?.info?.id ||
            '';
          if (!sessionId) continue;

          if (isSessionArchivedEvent(evt)) {
            const closed = await closeRoute({ chatDir: env.CHAT_DIR, routeIdOrConvId: sessionId, status: 'archived' });
            if (closed) logger.info(`[watch] ${agentId} session ${sessionId} archived/deleted -> closed route ${closed.route_id}`);
            continue;
          }

          if (isTurnDoneEvent(evt)) {
            const { id, text } = await fetchLastMessage(baseUrl, password, sessionId);
            await handleTurnFinished({ agentId, conversationId: sessionId, messageId: id, text, env, logger });
          }
        }
      }
    } catch (err) {
      if (signal.aborted) break;
      logger.warn(`[watch] ${agentId} SSE disconnected (${err.message}); reconnecting in 3s...`);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  logger.info(`[watch] Stopped ${agentId} SSE listener.`);
}

function runOdCli(args, env, daemonUrl) {
  return new Promise((resolve, reject) => {
    const finalArgs = daemonUrl ? [...args, '--daemon-url', daemonUrl] : args;
    const child = spawn(env.OD_BIN, [env.OD_CLI, ...finalArgs], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', OD_DATA_DIR: env.OD_DATA_DIR },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `od exited ${code}`));
    });
  });
}

async function fetchOdRunReply(runId, env, daemonUrl) {
  const pkgRaw = await runOdCli(['run', 'result-package', runId, '--json'], env, daemonUrl);
  const pkg = JSON.parse(pkgRaw);
  const logPath = pkg?.events?.logPath;
  if (!logPath) return '';
  const ndjson = await fs.readFile(logPath, 'utf8');
  return parseOdNdjson(ndjson);
}

async function checkOdArchives(env, daemonUrl, logger) {
  try {
    const res = await fetch(`${daemonUrl}/api/projects`);
    if (!res.ok) return;
    const { projects = [] } = await res.json();
    const byId = new Map(projects.map((p) => [p.id, p]));
    const store = await readRoutes(env.CHAT_DIR);

    for (const route of Object.values(store.by_route || {})) {
      if (route?.status !== 'active') continue;
      if (route.created_id !== 'odchat' && route.next_turn_id !== 'odchat') continue;
      if (!route.source_project_id) continue;
      const proj = byId.get(route.source_project_id);
      if (!proj || proj.status === 'archived') {
        await closeRoute({ chatDir: env.CHAT_DIR, routeIdOrConvId: route.route_id, status: 'archived' });
        logger.info(`[watch] Open Design project ${route.source_project_id} archived/missing -> closed route ${route.route_id}`);
      }
    }
  } catch {
    // ignore transient sidecar errors
  }
}

async function watchOpenDesign({ env, logger, signal }) {
  const daemonUrl = env.OD_DAEMON_URL || await discoverSidecarUrl();
  if (!daemonUrl || !env.OD_BIN || !env.OD_CLI) {
    logger.warn('[watch] Skipping od: sidecar or OD_BIN/OD_CLI not available.');
    return;
  }

  let lastSeq = 0;
  try {
    const initRaw = await runOdCli(['run', 'notices', '--json'], env, daemonUrl);
    const initJson = JSON.parse(initRaw);
    const notices = Array.isArray(initJson?.notices) ? initJson.notices : [];
    for (const n of notices) {
      if (typeof n.seq === 'number' && n.seq > lastSeq) lastSeq = n.seq;
    }
  } catch {
    // start from 0
  }

  logger.info(`[watch] Listening to od notices at ${daemonUrl} (after seq=${lastSeq})`);
  const archiveTimer = setInterval(() => {
    void checkOdArchives(env, daemonUrl, logger);
  }, 30000);

  while (!signal.aborted) {
    await new Promise((resolve) => {
      const args = [env.OD_CLI, 'run', 'notices', '--after', String(lastSeq), '--watch', '--json', '--daemon-url', daemonUrl];
      const child = spawn(env.OD_BIN, args, {
        env: { ...process.env, ...(process.platform === 'darwin' ? { ELECTRON_RUN_AS_NODE: '1' } : {}), OD_DATA_DIR: env.OD_DATA_DIR },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const onAbort = () => child.kill('SIGTERM');
      signal.addEventListener('abort', onAbort, { once: true });

      let buf = '';
      child.stdout.on('data', async (chunk) => {
        buf += chunk.toString();
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const notice = JSON.parse(trimmed);
            if (typeof notice.seq === 'number' && notice.seq > lastSeq) lastSeq = notice.seq;
            if ((notice.kind === 'new_reply' || notice.kind === 'needs_reply') && notice.conversationId && notice.runId) {
              const text = await fetchOdRunReply(notice.runId, env, daemonUrl);
              await handleTurnFinished({
                agentId: 'od',
                conversationId: notice.conversationId,
                messageId: notice.runId,
                text,
                env,
                logger,
              });
            }
          } catch {
            // ignore non-JSON output
          }
        }
      });

      child.on('close', () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });

    if (!signal.aborted) await new Promise((r) => setTimeout(r, 3000));
  }

  clearInterval(archiveTimer);
  logger.info('[watch] Stopped od notices listener.');
}

export async function startEventWatcher({ env, logger }) {
  const stopController = new AbortController();
  process.on('SIGINT', () => stopController.abort());
  process.on('SIGTERM', () => stopController.abort());

  const activeWorkers = new Map();
  const ocServer = await resolveOcServer(env);
  let syncing = false;
  let resyncQueued = false;

  const syncWatchers = async () => {
    if (stopController.signal.aborted) return;
    if (syncing) {
      resyncQueued = true;
      return;
    }
    syncing = true;
    try {
      const needed = await getActiveWatchPlatforms(env.CHAT_DIR);

      for (const [platform, ctrl] of activeWorkers.entries()) {
        if (!needed.has(platform)) {
          ctrl.abort();
          activeWorkers.delete(platform);
        }
      }

      for (const platform of needed) {
        if (activeWorkers.has(platform)) continue;
        const ctrl = new AbortController();
        stopController.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
        activeWorkers.set(platform, ctrl);

        if (platform === 'ch') {
          void watchSseServer({ agentId: 'ch', baseUrl: env.CH_SERVER_URL, password: env.CH_PASSWORD, env, logger, signal: ctrl.signal });
        } else if (platform === 'oc') {
          void watchSseServer({ agentId: 'oc', baseUrl: ocServer.url, password: ocServer.password, env, logger, signal: ctrl.signal });
        } else if (platform === 'od') {
          void watchOpenDesign({ env, logger, signal: ctrl.signal });
        }
      }
    } finally {
      syncing = false;
      if (resyncQueued) {
        resyncQueued = false;
        void syncWatchers();
      }
    }
  };

  await syncWatchers();
  if (activeWorkers.size === 0) {
    logger.info('[watch] No active routes in routes.json yet; standing by for active routes...');
  }

  const { bridgeDir } = routesPaths(env.CHAT_DIR);
  await fs.mkdir(bridgeDir, { recursive: true });
  const watcher = fsSync.watch(bridgeDir, { persistent: true }, () => {
    void syncWatchers();
  });
  const pollTimer = setInterval(() => {
    void syncWatchers();
  }, 5000);

  await new Promise((resolve) => {
    stopController.signal.addEventListener('abort', () => {
      watcher.close();
      clearInterval(pollTimer);
      resolve();
    }, { once: true });
  });
}

export { fetchLastMessage, resolveOcServer };
