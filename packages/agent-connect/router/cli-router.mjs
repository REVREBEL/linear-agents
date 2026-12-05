#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAdapter, resolveAgentId } from '../adapters/registry.mjs';
import { RotateNeededError } from '../adapters/opendesign.mjs';
import { loadEnv, saveChatVar } from '../state/env-store.mjs';
import { appendTranscript, createTranscript, logAgent } from '../state/ledger.mjs';
import { formatTurns, linkRoute, closeRoute, readRoutes, startRoute, updateRouteTurn, extractSourceIds } from '../state/route-store.mjs';
import { formatRoutedMessage } from './sanitizer.mjs';
import { fetchLastMessage, resolveOcServer, startEventWatcher } from './event-watcher.mjs';

const USAGE = `Usage:
  <agent> "<message>" [flags]
  pbpaste | <agent> [flags]

Subcommands:
  <agent> new                              Create a fresh conversation/session & save ID
  <agent> save --project|-p <id>           Persist project ID to ~/.config/chats/env
  <agent> save --conversation|-c <id>      Persist conversation/session ID to ~/.config/chats/env
  <agent> save --server|-s <url>           Persist server URL (chchat / occhat)
  <agent> list [--project|-p|--conversation|-c]

Routing Flags:
  --od                                     Route Source output -> Open Design
  --ch                                     Route Source output -> OpenChamber
  --oc                                     Route Source output -> OpenCode
  --chatgbt, --gpt                         Route Source output -> ChatGPT
  --all                                    Broadcast Source output -> all other agents in parallel
  --loop <N>                               Run N automated back-and-forth turns (default: 1)
  --stop-phrase <TEXT>                     Halt loop early if phrase appears (default: ACCEPTED)
  --native, -x                             Bypass routing flags; run Source directly
  --clipboard, -c                          Read initial message from macOS pbpaste
  --log-level <level>                      all|trace|debug|info|warn|error|fatal|none (default: info)
  --help, -h                               Print usage`;

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
  });
}

function makeLogger(level) {
  const silent = level === 'none' || level === 'fatal' || level === 'error';
  return {
    info: (msg) => { if (!silent) process.stderr.write(`${msg}\n`); },
    warn: (msg) => { if (level !== 'none') process.stderr.write(`WARN: ${msg}\n`); },
  };
}

function parseArgs(argv) {
  const opts = {
    source: 'chatgbt',
    targets: [],
    native: false,
    loopTurns: 1,
    stopPhrase: process.env.STOP_PHRASE || 'ACCEPTED',
    clipboard: false,
    logLevel: 'info',
    subcmd: 'send',
    subArgs: [],
    msgParts: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--source':
      case '-s':
        opts.source = resolveAgentId(argv[++i]);
        break;
      case '--od':
        opts.targets.push('od');
        break;
      case '--ch':
        opts.targets.push('ch');
        break;
      case '--oc':
        opts.targets.push('oc');
        break;
      case '--chatgbt':
      case '--chatgpt':
      case '--gpt':
        opts.targets.push('chatgbt');
        break;
      case '--all':
        opts.targets = ['od', 'ch', 'oc', 'chatgbt'];
        break;
      case '--native':
      case '-x':
        opts.native = true;
        break;
      case '--async':
      case '--keep-open':
        opts.keepOpen = true;
        break;
      case '--loop':
        opts.loopTurns = Math.max(1, Number.parseInt(argv[++i], 10) || 1);
        break;
      case '--stop-phrase':
        opts.stopPhrase = argv[++i] ?? 'ACCEPTED';
        break;
      case '--clipboard':
      case '-c':
        opts.clipboard = true;
        break;
      case '--log-level':
        opts.logLevel = argv[++i] ?? 'info';
        break;
      case '--help':
      case '-h':
        console.log(USAGE);
        process.exit(0);
        break;
      case 'new':
      case 'save':
      case 'list':
      case 'routes':
      case 'watch':
      case 'last':
      case 'link':
      case 'unlink':
      case 'stop':
        opts.subcmd = arg;
        opts.subArgs = argv.slice(i + 1);
        i = argv.length;
        break;
      default:
        opts.msgParts.push(arg);
        break;
    }
  }

  opts.targets = [...new Set(opts.targets)].filter((t) => t !== opts.source);
  return opts;
}

async function handleSubcommand(opts, env, logger) {
  if (opts.subcmd === 'routes') {
    const store = await readRoutes(env.CHAT_DIR);
    const list = Object.values(store.by_route || {}).sort((a, b) =>
      String(b.updated_at).localeCompare(String(a.updated_at))
    );
    if (opts.subArgs.includes('--json')) {
      console.log(JSON.stringify(list, null, 2));
      return;
    }
    if (list.length === 0) {
      console.log('No routes logged yet.');
      return;
    }
    for (const r of list) {
      console.log(
        `${r.route_id} | turns=${formatTurns(r.total_turns)} | created=${r.created_id} | target=${r.target_id || '-'} | last=${r.last_turn_id} | next=${r.next_turn_id || '-'} | status=${r.status} | conv=${r.source_conversation_id || '-'}`
      );
    }
    return;
  }
  if (opts.subcmd === 'watch') {
    if (opts.subArgs.includes('-d') || opts.subArgs.includes('--detach')) {
      const bridgeDir = path.join(env.CHAT_DIR, 'bridge');
      await fs.mkdir(bridgeDir, { recursive: true });
      const logFile = path.join(bridgeDir, 'watch.log');
      const outFd = fsSync.openSync(logFile, 'a');
      const scriptPath = fileURLToPath(import.meta.url);
      const child = spawn(process.execPath, [scriptPath, 'watch'], {
        detached: true,
        stdio: ['ignore', outFd, outFd],
        env: process.env,
      });
      child.unref();
      fsSync.closeSync(outFd);
      console.log(`Started agent-connect watch (PID ${child.pid}) -> ${logFile}`);
      return;
    }
    await startEventWatcher({ env, logger });
    return;
  }
  if (opts.subcmd === 'stop') {
    let pids = [];
    try {
      const out = execFileSync('pgrep', ['-f', 'cli-router\\.mjs watch'], { encoding: 'utf8' });
      pids = out
        .split(/\r?\n/)
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid !== process.pid);
    } catch {
      pids = [];
    }
    if (pids.length === 0) {
      console.log('agent-connect watch is not running.');
      return;
    }
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already exited
      }
    }
    console.log(`Stopped agent-connect watch (PID ${pids.join(', ')})`);
    return;
  }
  if (opts.subcmd === 'link') {
    let convId = '';
    let targetId = opts.targets[0] || '';
    for (let i = 0; i < opts.subArgs.length; i += 1) {
      const a = opts.subArgs[i];
      if (a === '--od') targetId = 'od';
      else if (a === '--ch') targetId = 'ch';
      else if (a === '--oc') targetId = 'oc';
      else if (a === '--chatgbt' || a === '--chatgpt' || a === '--gpt') targetId = 'chatgbt';
      else if (a === '--to' || a === '-t') targetId = resolveAgentId(opts.subArgs[++i]);
      else if (!a.startsWith('-') && !convId) convId = a;
    }
    const ids = extractSourceIds(opts.source, env);
    const finalConv = convId || ids.source_conversation_id;
    if (!finalConv || !targetId) {
      throw new Error('Usage: <agent> link [<conversation_id>] --to <target> (or --od|--ch|--oc|--chatgbt)');
    }
    const r = await linkRoute({
      chatDir: env.CHAT_DIR,
      sourceId: opts.source,
      targetId,
      conversationId: finalConv,
      projectId: ids.source_project_id,
    });
    console.log(`Linked ${r.route_id}: ${r.created_id} (${r.source_conversation_id}) -> ${r.target_id} [active]`);
    return;
  }
  if (opts.subcmd === 'unlink') {
    const id = opts.subArgs[0];
    if (!id) throw new Error('Usage: agent-connect unlink <route_id_or_conversation_id>');
    const closed = await closeRoute({ chatDir: env.CHAT_DIR, routeIdOrConvId: id, status: 'completed' });
    if (!closed) throw new Error(`Route not found: ${id}`);
    console.log(`Closed route ${closed.route_id}`);
    return;
  }
  if (opts.subcmd === 'last') {
    const convId =
      opts.subArgs[0] ||
      (opts.source === 'ch' ? env.CH_SESSION_ID : opts.source === 'oc' ? env.OC_SESSION_ID : '');
    if (!convId) {
      throw new Error('Provide a session ID: `<chchat|occhat> last <session_id>` (or save it with `save -c`).');
    }
    if (opts.source === 'ch') {
      const { text } = await fetchLastMessage(env.CH_SERVER_URL, env.CH_PASSWORD, convId);
      console.log(text);
      return;
    }
    if (opts.source === 'oc') {
      const oc = await resolveOcServer(env);
      const { text } = await fetchLastMessage(oc.url, oc.password, convId);
      console.log(text);
      return;
    }
    throw new Error(`\`last\` is supported for chchat and occhat.`);
  }
  const adapter = getAdapter(opts.source);
  if (opts.subcmd === 'new') {
    const id = await adapter.createNew({ env, logger });
    await startRoute({ chatDir: env.CHAT_DIR, sourceId: opts.source, targetIds: opts.targets, env });
    console.log(id);
    return;
  }
  if (opts.subcmd === 'list') {
    const flag = opts.subArgs[0] || '--conversation';
    const type = flag === '--project' || flag === '-p' ? 'project' : 'conversation';
    const out = await adapter.list({ type, env });
    if (typeof out === 'string') console.log(out);
    else console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (opts.subcmd === 'save') {
    const flag = opts.subArgs[0] || '';
    const val = opts.subArgs[1] ?? '';
    const map = {
      'chatgbt:--project': 'CHATGPT_PROJECT_ID',
      'chatgbt:-p': 'CHATGPT_PROJECT_ID',
      'chatgbt:--conversation': 'CHATGPT_UUID',
      'chatgbt:-c': 'CHATGPT_UUID',
      'od:--project': 'OD_PROJECT_ID',
      'od:-p': 'OD_PROJECT_ID',
      'od:--conversation': 'OD_CONV_ID',
      'od:-c': 'OD_CONV_ID',
      'ch:--conversation': 'CH_SESSION_ID',
      'ch:-c': 'CH_SESSION_ID',
      'ch:--server': 'CH_SERVER_URL',
      'ch:-s': 'CH_SERVER_URL',
      'oc:--conversation': 'OC_SESSION_ID',
      'oc:-c': 'OC_SESSION_ID',
      'oc:--server': 'OC_SERVER_URL',
      'oc:-s': 'OC_SERVER_URL',
    };
    const key = map[`${opts.source}:${flag}`];
    if (!key) {
      throw new Error(`Unknown save option for ${opts.source}: ${flag}`);
    }
    await saveChatVar(key, val);
    console.log(`Saved ${key}=${val}`);
  }
}

async function sendWithAutoRotate({ agentId, message, env, logger, transcriptPath }) {
  const adapter = getAdapter(agentId);
  try {
    return await adapter.send({ message, env, logger });
  } catch (err) {
    if (agentId === 'od' && err instanceof RotateNeededError) {
      logger.info('Context limit or handoff guard hit — rotating Open Design conversation...');
      const newConvId = await adapter.createNew({ env, logger });
      const handoffPrompt = `Our Open Design agent session hit its context limit or handoff guard, so we opened a fresh conversation (${newConvId}). Write a concise, self-contained handoff prompt summarizing the current state, completed work, and exact remaining steps so the fresh Open Design agent can continue without repeating finished work.`;
      const gpt = getAdapter('chatgbt');
      const refreshed = await gpt.send({ message: handoffPrompt, env, logger });
      if (transcriptPath) {
        await appendTranscript(
          transcriptPath,
          'System',
          `Rotated to new Open Design conversation \`${newConvId}\` and generated fresh handoff.`
        );
      }
      return await adapter.send({ message: refreshed, env, logger });
    }
    throw err;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = await loadEnv();
  const logger = makeLogger(opts.logLevel);

  if (opts.subcmd !== 'send') {
    await handleSubcommand(opts, env, logger);
    return;
  }

  let message = '';
  if (opts.clipboard) {
    message = execFileSync('pbpaste', [], { encoding: 'utf8' });
  } else if (opts.msgParts.length > 0) {
    message = opts.msgParts.join(' ');
  } else {
    message = await readStdin();
  }
  message = message.trim();

  if (!message) {
    console.error('Error: No message provided.');
    process.exit(1);
  }

  const route = await startRoute({
    chatDir: env.CHAT_DIR,
    sourceId: opts.source,
    targetIds: opts.native ? [] : opts.targets,
    env,
  });

  const sourceAdapter = getAdapter(opts.source);
  await logAgent(env.CHAT_DIR, opts.source, 'IN', message);
  const sourceReply = await sendWithAutoRotate({ agentId: opts.source, message, env, logger });
  await logAgent(env.CHAT_DIR, opts.source, 'OUT', sourceReply);

  if (opts.native || opts.targets.length === 0) {
    await updateRouteTurn({
      chatDir: env.CHAT_DIR,
      routeId: route.route_id,
      lastAgentId: opts.source,
      nextAgentId: null,
      status: 'completed',
      sourceId: opts.source,
      env,
    });
    console.log(sourceReply);
    return;
  }

  await updateRouteTurn({
    chatDir: env.CHAT_DIR,
    routeId: route.route_id,
    lastAgentId: opts.source,
    nextAgentId: opts.targets[0],
    status: 'active',
    sourceId: opts.source,
    env,
  });

  const transcriptPath =
    opts.loopTurns > 1
      ? await createTranscript(env.CHAT_DIR, `Source=${opts.source} Targets=${opts.targets.join(',')}`)
      : null;

  if (transcriptPath) {
    await appendTranscript(transcriptPath, `Turn 0 — ${sourceAdapter.name}`, sourceReply);
  }

  let currentPayload = formatRoutedMessage(opts.source, sourceReply);
  for (let turn = 1; turn <= opts.loopTurns; turn += 1) {
    if (opts.targets.length > 1) {
      const results = await Promise.allSettled(
        opts.targets.map(async (targetId) => {
          const targetAdapter = getAdapter(targetId);
          await logAgent(env.CHAT_DIR, targetId, `IN (from ${opts.source})`, currentPayload);
          const reply = await sendWithAutoRotate({
            agentId: targetId,
            message: currentPayload,
            env,
            logger,
            transcriptPath,
          });
          await logAgent(env.CHAT_DIR, targetId, 'OUT', reply);
          return { targetId, name: targetAdapter.name, reply };
        })
      );

      for (const res of results) {
        if (res.status === 'fulfilled') {
          console.log(`### [${opts.source} -> ${res.value.targetId} (Turn ${turn})]\n${res.value.reply}\n`);
          if (transcriptPath) {
            await appendTranscript(transcriptPath, `Turn ${turn} — ${res.value.name}`, res.value.reply);
          }
        } else {
          console.error(`Error from target: ${res.reason?.message || res.reason}`);
        }
      }
      await updateRouteTurn({
        chatDir: env.CHAT_DIR,
        routeId: route.route_id,
        lastAgentId: opts.targets[opts.targets.length - 1],
        nextAgentId: null,
        status: 'completed',
      });
      break;
    }

    const targetId = opts.targets[0];
    const targetAdapter = getAdapter(targetId);
    await logAgent(env.CHAT_DIR, targetId, `IN (from ${opts.source})`, currentPayload);
    const targetReply = await sendWithAutoRotate({
      agentId: targetId,
      message: currentPayload,
      env,
      logger,
      transcriptPath,
    });
    await logAgent(env.CHAT_DIR, targetId, 'OUT', targetReply);

    console.log(`### [${opts.source} -> ${targetId} (Turn ${turn})]\n${targetReply}\n`);
    if (transcriptPath) {
      await appendTranscript(transcriptPath, `Turn ${turn} — ${targetAdapter.name}`, targetReply);
    }

    const willLoopBack = opts.loopTurns > 1 && turn < opts.loopTurns && !(opts.stopPhrase && targetReply.includes(opts.stopPhrase));
    await updateRouteTurn({
      chatDir: env.CHAT_DIR,
      routeId: route.route_id,
      lastAgentId: targetId,
      nextAgentId: willLoopBack ? opts.source : null,
      status: willLoopBack ? 'active' : 'completed',
    });

    if (opts.stopPhrase && targetReply.includes(opts.stopPhrase)) {
      logger.info(`Stop phrase '${opts.stopPhrase}' detected. Stopping.`);
      break;
    }

    if (opts.loopTurns > 1 && turn < opts.loopTurns) {
      const returnPayload = formatRoutedMessage(targetId, targetReply);
      await logAgent(env.CHAT_DIR, opts.source, `IN (from ${targetId})`, returnPayload);
      const sourceLoopReply = await sendWithAutoRotate({
        agentId: opts.source,
        message: returnPayload,
        env,
        logger,
        transcriptPath,
      });
      await logAgent(env.CHAT_DIR, opts.source, 'OUT', sourceLoopReply);
      currentPayload = formatRoutedMessage(opts.source, sourceLoopReply);

      console.log(`### [${targetId} -> ${opts.source} (Turn ${turn})]\n${sourceLoopReply}\n`);
      if (transcriptPath) {
        await appendTranscript(transcriptPath, `Turn ${turn} — ${sourceAdapter.name}`, sourceLoopReply);
      }

      const willContinue = !(opts.stopPhrase && sourceLoopReply.includes(opts.stopPhrase)) && turn < opts.loopTurns;
      await updateRouteTurn({
        chatDir: env.CHAT_DIR,
        routeId: route.route_id,
        lastAgentId: opts.source,
        nextAgentId: willContinue ? targetId : null,
        status: willContinue ? 'active' : 'completed',
      });

      if (opts.stopPhrase && sourceLoopReply.includes(opts.stopPhrase)) {
        logger.info(`Stop phrase '${opts.stopPhrase}' detected. Stopping.`);
        break;
      }
    }
  }

  if (transcriptPath) {
    logger.info(`Transcript saved to: ${transcriptPath}`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
