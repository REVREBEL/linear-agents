"""Read-only cross-check of operator-pinned memory jobs against canonical Bridge ledger."""
import hashlib
import json
import os
import pathlib
import re
import datetime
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


REVIEW_KEY = re.compile(r"chatgpt-review:([0-9a-f]{64})")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"[0-9a-f]{64}")


def admitted_review(manifest, key, scope, source=None):
    """Reviewer records are first-class admissions; never synthesize /jobs records."""
    match = REVIEW_KEY.fullmatch(key)
    principal = manifest.get("reviewer")
    if not match or not isinstance(principal, dict) or scope.get("agentId") != "chatgpt":
        return False
    review_id = match.group(1)
    filename = pathlib.Path(LEDGER).parent / "github-events" / "review-inbox" / (review_id + ".json")
    record = regular_json(str(filename))
    if not isinstance(record, dict):
        return False
    session = record.get("reviewSession")
    if not isinstance(session, dict):
        return False
    root = session.get("repositoryRoot")
    if (record.get("role") != "chatgpt-user-review" or record.get("reviewId") != review_id or
            record.get("repository") != scope["repositoryId"] or record.get("originalIssueId") != scope["issueId"] or record.get("reviewer") != principal.get("linearUserId") or
            session.get("version") != 1 or session.get("jobKey") != key or session.get("scope") != scope or
            session.get("linearUserId") != principal.get("linearUserId") or
            not UUID.fullmatch(session.get("proofCommentId", "")) or
            not DIGEST.fullmatch(session.get("challengeDigest", "")) or
            not UUID.fullmatch(session.get("projectId", "")) or
            session["projectId"] not in record.get("projectIds", []) or
            manifest["repositories"].get(root) != scope["repositoryId"] or
            not SHA.fullmatch(record.get("headSha", "")) or session.get("headSha") != record["headSha"] or
            type(record.get("number")) is not int or record["number"] < 1 or
            record.get("prUrl") != f'https://github.com/{scope["repositoryId"]}/pull/{record["number"]}'):
        return False
    claimed_at = datetime.datetime.fromisoformat(record["claimedAt"].replace("Z", "+00:00"))
    if source is None:
        age = (datetime.datetime.now(datetime.timezone.utc) - claimed_at).total_seconds()
        return record.get("state") == "claimed" and 0 <= age <= 900
    delivery = record.get("delivery") or {}
    outcome = record.get("completionProof") or {}
    payload = {"status":"reviewed","summary":record.get("summary"),"githubReviewId":delivery.get("githubReviewId")}
    digest = hashlib.sha256(json.dumps(payload,ensure_ascii=False,separators=(",",":")).encode()).hexdigest()
    if (outcome.get("linearUserId") != principal.get("linearUserId") or
            not UUID.fullmatch(outcome.get("commentId","")) or outcome["commentId"] == session["proofCommentId"] or
            not DIGEST.fullmatch(outcome.get("challengeDigest","")) or outcome.get("payloadDigest") != digest):
        return False
    submitted_at = datetime.datetime.fromisoformat(delivery["githubSubmittedAt"].replace("Z", "+00:00"))
    return (record.get("state") == "reviewed" and source.get("jobId") == review_id and
            source.get("prNumber") == record.get("number") and source.get("headSha") == record["headSha"] and
            delivery.get("githubReviewedCommit") == record["headSha"] and
            isinstance(delivery.get("githubReviewer"), str) and
            delivery["githubReviewer"].lower() == principal.get("githubLogin", "").lower() and
            type(delivery.get("githubReviewId")) is int and delivery["githubReviewId"] > 0 and
            bool(delivery.get("verifiedAt")) and submitted_at >= claimed_at)

def admitted_job(manifest, record):
    """The root manifest is required but *never* proves a live admission alone."""
    try:
        if manifest.get("ledgerRoot") != LEDGER:
            return False
        key, job = record["jobKey"], record["trustedJob"]
        if job["scope"]["agentId"] == "chatgpt":
            return admitted_review(manifest, key, job["scope"], source=job)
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
        if agent == "mock":
            delivery = ledger.get("deliveryId", "")
            if (not DIGEST.fullmatch(delivery) or ledger.get("jobId") != delivery or
                    task_path != str(pathlib.Path(LEDGER).parent / "mock" / (delivery + ".json")) or
                    not UUID.fullmatch(ledger.get("agentSessionId", ""))):
                return False
        elif (not isinstance(task_path, str) or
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
                (task.get("agentSessionId") == ledger.get("agentSessionId") or
                 (agent != "mock" and task.get("agentSessionId") is None)))
    except (OSError, ValueError, TypeError, KeyError, AttributeError, UnicodeError, json.JSONDecodeError):
        return False

def admitted_receiver_scope(manifest, key, repository_root):
    """Return identity derived from canonical Bridge admission, never caller fields."""
    try:
        if (manifest.get("ledgerRoot") != LEDGER or
                not isinstance(key, str) or not 1 <= len(key) <= 256 or
                not isinstance(repository_root, str) or
                manifest["repositories"].get(repository_root) is None):
            return None
        repository = manifest["repositories"][repository_root]
        if key.startswith("chatgpt-review:"):
            match = REVIEW_KEY.fullmatch(key)
            if not match:
                return None
            filename = pathlib.Path(LEDGER).parent / "github-events" / "review-inbox" / (match.group(1) + ".json")
            record = regular_json(str(filename))
            session = record.get("reviewSession") if isinstance(record, dict) else None
            scope = session.get("scope") if isinstance(session, dict) else None
            if (not isinstance(scope, dict) or scope.get("repositoryId") != repository or
                    session.get("repositoryRoot") != repository_root or
                    not admitted_review(manifest, key, scope)):
                return None
            return dict(scope)
        filename = pathlib.Path(LEDGER) / hashlib.sha256(key.encode()).hexdigest() / "state.json"
        state = regular_json(str(filename))
        if (not isinstance(state, dict) or state.get("key") != key or
                state.get("repositoryRoot") != repository_root or
                state.get("state") not in ADMITTED or
                not isinstance(state.get("agent"), str) or
                not isinstance(state.get("issueId"), str) or
                not isinstance(state.get("jobId"), str) or not state["jobId"] or
                key != state["agent"] + ":" + state.get("deliveryId", "")):
            return None
        task_path = state.get("taskFile")
        if (not isinstance(task_path, str) or
                not task_path.startswith(repository_root + "/.linear-agent/projects/") or
                not task_path.endswith(".json") or
                os.path.normpath(task_path) != task_path or "/../" in task_path):
            return None
        task = regular_json(task_path)
        if not isinstance(task, dict):
            return None
        issue = task.get("issueMetadata") or {}
        tenant = task.get("organizationId")
        if (not isinstance(tenant, str) or not tenant or
                (task.get("issueId") or issue.get("id")) != state["issueId"] or
                (task.get("agentSessionId") is not None and
                 task.get("agentSessionId") != state.get("agentSessionId"))):
            return None
        return {"tenantId": tenant, "agentId": state["agent"],
                "repositoryId": repository, "issueId": state["issueId"]}
    except (OSError, ValueError, TypeError, KeyError, AttributeError, UnicodeError, json.JSONDecodeError):
        return None


def admitted_receiver(manifest, key, scope):
    """Compatibility predicate; identity is always independently derived."""
    if not isinstance(scope, dict):
        return False
    root = next((root for root, repo in manifest.get("repositories", {}).items()
                 if repo == scope.get("repositoryId")), None)
    return admitted_receiver_scope(manifest, key, root) == scope
