"""Read-only cross-check of operator-pinned memory jobs against canonical Bridge ledger."""
import hashlib
import json
import os
import pathlib
import stat

LEDGER = "/opt/state/services/agent-bridge/linear-agent-bridge/linear-jobs/job-state"
ADMITTED = frozenset(("queued", "launching", "running", "waiting_quota",
                      "awaiting_external", "completed"))


def regular_json(path, limit=131072):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or not 0 < st.st_size <= limit:
            return None
        content = os.read(fd, limit + 1)
        if not 0 < len(content) <= limit:
            return None
        return json.loads(content)
    finally:
        os.close(fd)


def admitted_job(manifest, record):
    """The root manifest is required but *never* proves a live admission alone."""
    try:
        if manifest.get("ledgerRoot") != LEDGER:
            return False
        key, job = record["jobKey"], record["trustedJob"]
        repo_roots = [root for root, repo in manifest["repositories"].items()
                      if repo == job["scope"]["repositoryId"]]
        if not repo_roots or not isinstance(key, str) or len(key) > 256:
            return False
        file = pathlib.Path(LEDGER) / hashlib.sha256(key.encode()).hexdigest() / "state.json"
        ledger = regular_json(str(file))
        if not isinstance(ledger, dict) or ledger.get("key") != key:
            return False
        agent = job["scope"]["agentId"]
        if (ledger.get("agent") != agent or ledger.get("jobId") != job["jobId"] or
            ledger.get("issueId") != job["scope"]["issueId"] or
            ledger.get("repositoryRoot") not in repo_roots or
            ledger.get("state") not in ADMITTED or
            key != agent + ":" + ledger.get("deliveryId", "")):
            return False
        task_path = ledger.get("taskFile")
        root = ledger["repositoryRoot"]
        if (not isinstance(task_path, str) or
            not task_path.startswith(root + "/.linear-agent/projects/") or
            not task_path.endswith(".json") or
            os.path.normpath(task_path) != task_path or
            "/../" in task_path):
            return False
        task = regular_json(task_path)
        if not isinstance(task, dict):
            return False
        issue = task.get("issueMetadata") or {}
        return (task.get("organizationId") == job["scope"]["tenantId"] and
                (task.get("issueId") or issue.get("id")) == job["scope"]["issueId"] and
                (task.get("agentSessionId") is None or
                 task.get("agentSessionId") == ledger.get("agentSessionId")))
    except (OSError, ValueError, TypeError, KeyError, UnicodeError, json.JSONDecodeError):
        return False

def admitted_receiver(manifest, key, scope):
    """Authenticate a new receiver independently of a pinned source approval.

    The receiving delivery must already have its own canonical queued task
    and ledger record. Only its four-part identity may authorize a read;
    source PR, receipt and signing authorization remain exclusively pinned
    to the original memory-producing job.
    """
    try:
        if (manifest.get("ledgerRoot") != LEDGER or
                not isinstance(key, str) or not 1 <= len(key) <= 256 or
                not isinstance(scope, dict) or
                set(scope) != {"tenantId", "agentId", "repositoryId", "issueId"}):
            return False
        roots = [root for root, repo in manifest["repositories"].items()
                 if repo == scope["repositoryId"]]
        if not roots:
            return False
        filename = pathlib.Path(LEDGER) / hashlib.sha256(key.encode()).hexdigest() / "state.json"
        state = regular_json(str(filename))
        if (not isinstance(state, dict) or state.get("key") != key or
                state.get("agent") != scope["agentId"] or
                state.get("issueId") != scope["issueId"] or
                state.get("repositoryRoot") not in roots or
                state.get("state") not in ADMITTED or
                key != state["agent"] + ":" + state.get("deliveryId", "") or
                not isinstance(state.get("jobId"), str) or
                not state["jobId"]):
            return False
        task_path = state.get("taskFile")
        root = state["repositoryRoot"]
        if (not isinstance(task_path, str) or
                not task_path.startswith(root + "/.linear-agent/projects/") or
                not task_path.endswith(".json") or
                os.path.normpath(task_path) != task_path or
                "/../" in task_path):
            return False
        task = regular_json(task_path)
        if not isinstance(task, dict):
            return False
        issue = task.get("issueMetadata") or {}
        return (task.get("organizationId") == scope["tenantId"] and
                (task.get("issueId") or issue.get("id")) == scope["issueId"] and
                (task.get("agentSessionId") is None or
                 task.get("agentSessionId") == state.get("agentSessionId")))
    except (OSError, ValueError, TypeError, KeyError, UnicodeError,
            json.JSONDecodeError):
        return False
