#!/usr/bin/env python3
import json
import os
import re
import shutil
from pathlib import Path

BACKUP = Path("/opt/backup/abr-132-notebooklm")
BACKUP.mkdir(parents=True, exist_ok=True)
os.chmod(BACKUP, 0o700)

TOOLS = [
    "notebook_list", "notebook_describe", "source_list", "source_read",
    "source_search", "chat_ask", "chat_start", "chat_status", "chat_cancel",
]
RELAY_URL = "http://127.0.0.1:9430/mcp/notebooklm"
STDIO = "/opt/services/notebooklm-relay/notebooklm-stdio-client.mjs"
NODE = "/opt/bin/node"
GEMINI_HOME = Path("/opt/state/agents/gemini")
GEMINI_SETTINGS = GEMINI_HOME / ".gemini/settings.json"
ANTIGRAVITY_MCP = GEMINI_HOME / ".gemini/config/mcp_config.json"
OPENCODE_SESSION = Path("/opt/state/agents/chatgpt-cli/notebooklm-session.json")


def backup(path):
    path = Path(path)
    if path.exists():
        target = BACKUP / (str(path).lstrip("/").replace("/", "__") + ".bak")
        if not target.exists():
            shutil.copy2(path, target)


def load_json(path):
    path = Path(path)
    if path.exists():
        backup(path)
        return json.loads(path.read_text())
    path.parent.mkdir(parents=True, exist_ok=True)
    return {}


def save_json(path, data, mode=None, owner=None, group=None):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name("." + path.name + ".abr132-tmp")
    temporary.write_text(json.dumps(data, indent=2) + "\n")
    if owner is not None or group is not None:
        os.chown(temporary, -1 if owner is None else owner,
                 -1 if group is None else group)
    if mode is not None:
        os.chmod(temporary, mode)
    elif path.exists():
        os.chmod(temporary, path.stat().st_mode & 0o777)
    os.replace(temporary, path)
    if owner is not None or group is not None:
        os.chown(path, -1 if owner is None else owner,
                 -1 if group is None else group)
    if mode is not None:
        os.chmod(path, mode)


# System-wide Gemini settings must not expose a NotebookLM connection to
# unrelated users or clients. Keep the integration in the agent-only HOME.
gemini_system = Path("/etc/gemini-cli/settings.json")
system_data = load_json(gemini_system)
system_servers = system_data.get("mcpServers")
if isinstance(system_servers, dict):
    system_servers.pop("notebooklm-mcp", None)
save_json(gemini_system, system_data, mode=0o644, owner=0, group=0)

# Gemini CLI expands variables in its MCP server env block. The stdio adapter
# receives the bearer only from the exact Bridge-launched process.
gemini_user = load_json(GEMINI_SETTINGS)
gemini_user.setdefault("mcpServers", {})["notebooklm-mcp"] = {
    "command": NODE,
    "args": [STDIO],
    "env": {
        "NOTEBOOKLM_MCP_URL": RELAY_URL,
        "NOTEBOOKLM_MCP_TOKEN": "$NOTEBOOKLM_MCP_TOKEN",
    },
    "includeTools": TOOLS,
    "timeout": 180000,
}
save_json(GEMINI_SETTINGS, gemini_user, mode=0o600,
          owner=__import__("pwd").getpwnam("agent-bridge").pw_uid,
          group=__import__("grp").getgrnam("agent-bridge").gr_gid)

# Antigravity CLI inherits the job-scoped environment into its stdio MCP
# process. It uses the dedicated global mcp_config.json profile.
agy_data = load_json(ANTIGRAVITY_MCP)
agy_data.setdefault("mcpServers", {})["notebooklm-mcp"] = {
    "command": NODE,
    "args": [STDIO],
    "env": {"NOTEBOOKLM_MCP_URL": RELAY_URL},
}
save_json(ANTIGRAVITY_MCP, agy_data, mode=0o600,
          owner=__import__("pwd").getpwnam("agent-bridge").pw_uid,
          group=__import__("grp").getgrnam("agent-bridge").gr_gid)

# OpenCode v2 uses mcp.servers and local stdio transport. Environment
# substitution keeps the bearer out of the file and process arguments.
OPENCODE_SESSION.parent.mkdir(parents=True, exist_ok=True)
save_json(OPENCODE_SESSION, {
    "mcp": {
        "servers": {
            "notebooklm-mcp": {
                "type": "local",
                "command": [NODE, STDIO],
                "cwd": "/opt/services/notebooklm-relay",
                "environment": {
                    "NOTEBOOKLM_MCP_URL": RELAY_URL,
                    "NOTEBOOKLM_MCP_TOKEN": "{env:NOTEBOOKLM_MCP_TOKEN}",
                },
                "disabled": False,
                "protocol": "legacy",
                "timeout": {
                    "startup": 45000,
                    "catalog": 30000,
                    "execution": 180000,
                },
            }
        }
    }
}, mode=0o600,
   owner=__import__("pwd").getpwnam("agent-bridge").pw_uid,
   group=__import__("grp").getgrnam("agent-bridge").gr_gid)

# Remove the previous direct/global entry. Job execution receives only the
# private per-process OpenCode config above.
opencode_global = Path("/opt/config/opencode/opencode.json")
opencode_data = load_json(opencode_global)
global_mcp = opencode_data.get("mcp")
if isinstance(global_mcp, dict):
    global_mcp.pop("notebooklm-mcp", None)
    if isinstance(global_mcp.get("servers"), dict):
        global_mcp["servers"].pop("notebooklm-mcp", None)
save_json(opencode_global, opencode_data)

# These clients are outside the three approved runtime adapters. Remove
# their old direct entries so they cannot bypass the capability relay.
for path in [
    Path("/opt/state/agents/codex/config.toml"),
    Path("/etc/codex/requirements.toml"),
]:
    if path.exists():
        backup(path)
        text = path.read_text()
        text = re.sub(
            r"(?ms)^\[mcp_servers\.notebooklm-mcp\]\n.*?(?=^\[|\Z)",
            "",
            text,
        )
        path.write_text(text.rstrip() + "\n")

for path in [
    Path("/opt/config/qwen-code/settings.json"),
    Path("/opt/state/agents/kilo/kilo/kilo.json"),
]:
    if not path.exists():
        continue
    data = load_json(path)
    for key in ("mcpServers", "mcp"):
        if isinstance(data.get(key), dict):
            data[key].pop("notebooklm-mcp", None)
    save_json(path, data)

try:
    import pwd
    import grp
    uid = pwd.getpwnam("agent-bridge").pw_uid
    gid = grp.getgrnam("agent-bridge").gr_gid
    os.chown(OPENCODE_SESSION, uid, gid)
except KeyError:
    pass
os.chmod(OPENCODE_SESSION, 0o600)

print("NotebookLM agent MCP configuration installed.")
print("Gemini and Antigravity use /opt/state/agents/gemini as their agent HOME.")
print("OpenCode v2 receives its authenticated local stdio adapter only for a job-scoped session.")
print("System-wide and unsupported direct NotebookLM MCP entries were removed.")
