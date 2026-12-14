import fs from "node:fs/promises";
import path from "node:path";
import { withLocalAgentCheckpoint } from "../../memory/local-agent-checkpoint.mjs";
import { prepareLocalAgentTask } from "../../jobs/preparation/local-task-preparation.mjs";
import { dispatchMockAgent, dispatchGemmaAgent } from "../../jobs/dispatch/simple-agent-dispatch.mjs";
import { dispatchAntigravityAgent } from "../../jobs/dispatch/antigravity-dispatch.mjs";
import { dispatchChatgptCliAgent } from "../../jobs/dispatch/chatgpt-cli-dispatch.mjs";
import { dispatchChatgptHumanHandoff } from "../../jobs/dispatch/chatgpt-human-handoff.mjs";
import { dispatchLocalTraeAgent } from "../../jobs/dispatch/trae-local-dispatch.mjs";
import { dispatchGeminiAgent } from "../../jobs/dispatch/gemini-dispatch.mjs";

async function prepareMockAgentTask({ job, route, safeJobId, jobsDir, extractPromptContext, extractAgentSessionId }) {
  if (!jobsDir || !path.isAbsolute(jobsDir)) {
    throw new Error("Mock Agent runtime job directory is required");
  }
  const promptContext = extractPromptContext(job);
  if (!promptContext || !String(promptContext).trim()) {
    const error = new Error("Missing usable task prompt");
    error.code = "MISSING_TASK_PROMPT";
    throw error;
  }
  const taskDir = path.join(jobsDir, "mock");
  await fs.mkdir(taskDir, { recursive: true, mode: 0o700 });
  const filename = path.join(taskDir, safeJobId + ".json");
  const agentSessionId = extractAgentSessionId?.(job) || job.agentSessionId || job.payload?.data?.agentSessionId || null;
  const completionUrl = job.completionUrl || job.payload?.data?.completionUrl || null;
  const issueId = job.issueMetadata?.id || job.issueId || null;
  const routedJob = {
    ...job,
    issueId,
    agentSessionId,
    completionUrl,
    payload: {
      ...(job.payload || {}),
      data: {
        ...(job.payload?.data || {}),
        promptContext,
        agentSessionId,
        completionUrl,
      },
    },
    resolvedRouting: {
      repositoryRoot: route.repositoryRoot,
      projectScope: route.projectScope,
      launchDirectory: route.launchDirectory,
      linearProjectId: route.projectId,
      linearInitiativeId: route.initiativeId,
    },
  };
  await fs.writeFile(filename, JSON.stringify(routedJob, null, 2), { mode: 0o600 });
  return { workspace: route.launchDirectory || route.repositoryRoot, filename, routedJob };
}

/**
 * Run a previously admitted Linux-local job, without owning HTTP responses.
 * Preparing the task and its durable ledger transition must precede launch.
 * Trae alone owns its launching transition inside dispatchLocalTraeAgent so
 * its private callback capability is committed before spawning the process.
 * The other launch adapters retain their original await / fire-and-forget
 * semantics, including the original unknown-agent 202 response behavior.
 */
export async function coordinateLocalExecution({
  job, route, agent, jobKey, safeJobId, credential, host,
  jobStore, jobsDir, activeTaskMemory, drainProgressWrites, retrieveMemuMemory,
  notebookLmCapabilities = null,
  loadVerifiedMemoryReference = null,
  extractDirectTask, extractPromptContext, extractAgentSessionId,
  agySessionQueue, readAgyProjectConversation, saveAgyProjectConversation,
  recordResumedConversation, startAntigravity,
  enqueueChatgptHandoff, startChatgptOpenCode, projectDir,
  traeBin, traeArgsTemplate, buildGenericArgs, maskArg, attachProcessLogs,
  startGemma, geminiBin, geminiLaunchMode, geminiArgsTemplate,
  startGeminiInWarp, buildGeminiLaunch, spawnProcess,
  logger = console, managedSubmission = null,
  prepareTask = prepareLocalAgentTask,
  dispatchers = {
    mock: dispatchMockAgent,
    antigravity: dispatchAntigravityAgent,
    chatgptCli: dispatchChatgptCliAgent,
    chatgptHuman: dispatchChatgptHumanHandoff,
    trae: dispatchLocalTraeAgent,
    gemma: dispatchGemmaAgent,
    gemini: dispatchGeminiAgent,
  },
}) {
  let prepared;
  try {
    if (agent === "mock") {
      // Mock Agent is an operator-driven Worker integration, not a local coding
      // process. Keep its task envelope in writable runtime state, never in the
      // read-only repository workspace or the coding-agent memory lifecycle.
      prepared = await prepareMockAgentTask({ job, route, safeJobId, jobsDir, extractPromptContext, extractAgentSessionId });
      await jobStore.transition(jobKey, "queued", {
        taskFile: prepared.filename,
        repositoryRoot: route.repositoryRoot,
        workspace: prepared.workspace,
        agentSessionId: prepared.routedJob.agentSessionId,
        issueId: prepared.routedJob.issueId,
      });
    } else {
      prepared = await prepareTask({
        job, route, agent, jobKey, safeJobId, jobStore,
        activeTaskMemory, drainProgressWrites, retrieveMemuMemory,
        loadVerifiedMemoryReference,extractDirectTask, extractPromptContext,
      });
    }
  } catch (error) {
    if (error?.code === "MISSING_TASK_PROMPT") {
      return { status: 422, body: { ok: false, accepted: false, error: error.message } };
    }
    throw error;
  }
  const { workspace, filename, routedJob } = prepared;
  if (agent !== "mock") {
    jobStore = withLocalAgentCheckpoint({ jobStore, memory: activeTaskMemory, jobKey, agent, logger });
  }
  logger.log("\nLinear job received");
  logger.log(`Host: ${host}`);
  logger.log(`Saved to: ${filename}`);
  logger.log(`Resolved workspace: ${workspace}`);
  logger.log(`Project scope: ${route.projectScope}`);

  if (managedSubmission) {
    // Managed dispatch is mutually exclusive with legacy callbacks and
    // credential-bearing provider launchers. Await durable launch acceptance.
    await managedSubmission.dispatch({agent, job:routedJob, route, jobKey, workspace, filename,
      prompt:extractPromptContext(routedJob)});
    return {status:202,body:{ok:true,accepted:true,jobId:safeJobId,host}};
  }

  if (agent !== "trae") await jobStore.transition(jobKey, "launching", { attempts: 1 });
  let notebookLmCapabilityToken = null;
  if (notebookLmCapabilities && agent === "gemini" &&
      !(agent === "gemini" && geminiLaunchMode === "warp")) {
    try {
      notebookLmCapabilityToken = (await notebookLmCapabilities.issue({ jobKey })).token;
    } catch {
      await jobStore.transition(jobKey, "failed", {
        error: "NotebookLM capability could not be bound to the admitted agent session",
      });
      throw Error("NOTEBOOKLM_CAPABILITY_ISSUANCE_FAILED");
    }
  }
  if (agent === "mock") {
    await dispatchers.mock({ jobStore, jobKey, filename });
  } else if (agent === "antigravity") {
    dispatchers.antigravity({
      job: routedJob, route, filename, workspace, jobKey, credential,
      agySessionQueue, extractAgentSessionId, readAgyProjectConversation,
      saveAgyProjectConversation, recordResumedConversation, startAntigravity,
      notebookLmCapabilityToken,
      notebookLmCapabilities,
      jobStore,
    });
  } else if (agent === "chatgpt-cli") {
    dispatchers.chatgptCli({
      job: routedJob, workspace, jobKey, credential,
      enqueueChatgptHandoff, startChatgptOpenCode, jobStore,
      notebookLmCapabilityToken,
      notebookLmCapabilities,
    });
  } else if (agent === "chatgpt") {
    await dispatchers.chatgptHuman({
      route, job: routedJob, filename, safeJobId, jobKey,
      jobStore, extractPromptContext, enqueueChatgptHandoff,
      projectDir,
    });
  } else if (agent === "trae") {
    await dispatchers.trae({
      job: routedJob, filename, workspace, jobKey, credential,
      repositoryRoot: route.repositoryRoot, traeBin,
      traeArgsTemplate, jobStore,
      extractPromptContext, extractAgentSessionId,
      buildGenericArgs, maskArg, attachProcessLogs,
    });
  } else if (agent === "gemma") {
    dispatchers.gemma({
      job: routedJob, workspace, jobKey, credential, startGemma, jobStore,
    });
  } else if (agent === "gemini") {
    await dispatchers.gemini({
      job: routedJob, filename, workspace, jobKey, credential,
      geminiBin, geminiLaunchMode, geminiArgsTemplate,
      jobStore, extractPromptContext, startGeminiInWarp,
      buildGeminiLaunch, buildGenericArgs, maskArg, attachProcessLogs,
      spawnProcess, notebookLmCapabilityToken,
    });
  } else {
    await jobStore.transition(jobKey, "failed", { error: "Unknown agent host" });
    logger.log(`Unknown agent hostname: ${host}. Job saved but not executed.`);
  }

  return { status: 202, body: { ok: true, accepted: true, jobId: safeJobId, host } };
}
