#!/usr/bin/python3
"""Drop privileges and expose only approved service credentials."""
import ctypes
import fcntl
import grp
import json
import os
import pwd
import shlex
import socket
import stat
import sys

SECRETS = {
    'agent-bridge': (
        'AGENT_BRIDGE_PRIVATE_KEY', 'BEAM_API_KEY', 'CLOUDFLARE_ACCOUNT_ID',
        'CLOUDFLARE_API_TOKEN', 'BRIDGE_SHARED_SECRET', 'LINEAR_API_KEY',
        'ANTIGRAVITY_LINEAR_CLIENT_SECRET', 'ANTIGRAVITY_GITHUB_SECRET',
        'GEMINI_LINEAR_CLIENT_SECRET', 'TRAE_GITHUB_SECRET',
        'CHATGPT_LINEAR_CLIENT_SECRET', 'CHATGPT_GITHUB_SECRET',
        'MOCK_LINEAR_CLIENT_SECRET', 'CHATGPT_HANDOFF_CALLBACK_TOKEN',
        'OPENROUTER_API_KEY', 'MISTRAL_API_KEY', 'LITELLM_MASTER_KEY',
        'REFLECTION_API_KEY',
    ),
    'notebooklm-authority': ('NOTEBOOKLM_AUTHORITY_SECRET',),
    'opencode': ('OPENCODE_PASSWORD', 'OPENCODE_JWT_SECRET'),
    'openchamber': ('OPENCHAMBER_UI_PASSWORD',),
    'memu': (),
    'semantic-perch-intelligence-mcp': ('CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'),
}
USERS = {
    'agent-bridge': 'agent-bridge',
    'notebooklm-authority': 'notebooklm-authority',
    'opencode': 'opencode',
    'openchamber': 'openchamber',
    'memu': 'memu',
    'semantic-perch-intelligence-mcp': 'perch-mcp',
}


def create_inherited_secret_fd(secret, label='notebooklm-authority'):
    """Pass a secret to the Bridge process without placing it in child env."""
    if not hasattr(os, 'memfd_create'):
        raise RuntimeError('MEMFD_SECRET_HANDOFF_UNAVAILABLE')
    fd = os.memfd_create(label, os.MFD_ALLOW_SEALING)
    try:
        os.write(fd, secret.encode('utf-8'))
        os.lseek(fd, 0, os.SEEK_SET)
        seals = (fcntl.F_SEAL_WRITE | fcntl.F_SEAL_GROW |
                 fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_SEAL)
        fcntl.fcntl(fd, fcntl.F_ADD_SEALS, seals)
        os.set_inheritable(fd, True)
        return fd
    except Exception:
        os.close(fd)
        raise


def create_live_admission_socket(directory, group):
    """Bind as root before dropping privileges; agents cannot replace it."""
    info = os.lstat(directory)
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise RuntimeError('UNTRUSTED_NOTEBOOKLM_ADMISSION_DIRECTORY')
    path = os.path.join(directory, 'validate.sock')
    try:
        old = os.lstat(path)
    except FileNotFoundError:
        pass
    else:
        if not stat.S_ISSOCK(old.st_mode) or old.st_uid != 0:
            raise RuntimeError('UNTRUSTED_NOTEBOOKLM_ADMISSION_SOCKET')
        os.unlink(path)
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        listener.bind(path)
        os.chown(path, 0, group, follow_symlinks=False)
        os.chmod(path, 0o660)
        listener.listen(128)
        listener.set_inheritable(True)
        return listener.detach()
    except Exception:
        listener.close()
        raise


def notebooklm_runtime_settings(path='/opt/config/agent-bridge/runtime.env'):
    """Read only NotebookLM feature settings from the protected runtime config."""
    keys = {'BRIDGE_NOTEBOOKLM_MCP_ENABLED', 'BRIDGE_NOTEBOOKLM_CAPABILITY_TTL_MS'}
    settings = {}
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return settings
    with os.fdopen(fd, 'r', encoding='utf-8') as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_size > 1024 * 1024:
            raise RuntimeError('UNTRUSTED_BRIDGE_RUNTIME_CONFIG')
        for line in source:
            name, sep, value = line.strip().partition('=')
            if name not in keys or not sep:
                continue
            parts = shlex.split(value)
            if len(parts) != 1 or name in settings:
                raise RuntimeError('INVALID_NOTEBOOKLM_RUNTIME_CONFIG')
            settings[name] = parts[0]
    return settings


def main():
    if os.geteuid() != 0 or len(sys.argv) < 4 or sys.argv[1] not in SECRETS or sys.argv[2] != '--':
        print('usage: op-env -- op-service-exec SERVICE -- COMMAND [ARGS]', file=sys.stderr)
        return 2
    service, command = sys.argv[1], sys.argv[3:]
    if not command:
        return 2
    wanted = SECRETS[service]
    missing = [key for key in wanted if not os.environ.get(key)]
    if missing:
        print('missing environment secret names: ' + ', '.join(missing), file=sys.stderr)
        return 1
    user = pwd.getpwnam(USERS[service])
    env = {
        'PATH': '/opt/bin:/usr/local/bin:/usr/bin:/bin',
        'HOME': user.pw_dir, 'USER': user.pw_name, 'LOGNAME': user.pw_name,
    }
    env.update((key, os.environ[key]) for key in wanted)
    inherited_fd = None
    admission_fd = None
    reviewer_fd = None
    if service == 'agent-bridge':
        # Optional reviewer-only credentials from the canonical environment.
        # Keep them out of every child environment and pass once by sealed FD.
        reviewer_settings = (
            'CHATGPT_REVIEW_MODE', 'CHATGPT_REVIEW_MEMORY_ENABLED',
            'CHATGPT_REVIEW_LINEAR_USER_ID', 'CHATGPT_REVIEW_GITHUB_LOGIN',
            'CHATGPT_REVIEW_NOTIFY_MODE', 'CHATGPT_REVIEW_LINEAR_TEAM_ID',
            'BRIDGE_VERIFIED_MEMORY_ENABLED',
        )
        env.update((key, os.environ[key]) for key in reviewer_settings if key in os.environ)
        review_keys = ('CHATGPT_REVIEW_INBOX_TOKEN', 'CHATGPT_REVIEW_GITHUB_TOKEN')
        reviewer_secrets = {key: os.environ[key] for key in review_keys if os.environ.get(key)}
        if len(reviewer_secrets) == len(review_keys):
            reviewer_fd = create_inherited_secret_fd(json.dumps(reviewer_secrets), 'chatgpt-reviewer')
            env['CHATGPT_REVIEW_CREDENTIAL_FD'] = str(reviewer_fd)
        secret = os.environ.get('NOTEBOOKLM_AUTHORITY_SECRET')
        if secret:
            inherited_fd = create_inherited_secret_fd(secret)
            env['NOTEBOOKLM_AUTHORITY_FD'] = str(inherited_fd)
            env['NOTEBOOKLM_AUTHORITY_SOCKET'] = '/run/notebooklm-authority/authority.sock'
        # The canonical op-env resolver intentionally filters inherited environment.
        # Read only these nonsecret settings before the privilege drop so the
        # protected listening descriptor exists when the Bridge feature is enabled.
        settings = notebooklm_runtime_settings()
        enabled = os.environ.get('BRIDGE_NOTEBOOKLM_MCP_ENABLED', settings.get('BRIDGE_NOTEBOOKLM_MCP_ENABLED', 'false'))
        if enabled not in ('true', 'false'):
            raise RuntimeError('INVALID_NOTEBOOKLM_ENABLED_FLAG')
        env['BRIDGE_NOTEBOOKLM_MCP_ENABLED'] = enabled
        if enabled == 'true':
            if not secret or len(secret.encode('utf-8')) < 32:
                raise RuntimeError('NOTEBOOKLM_AUTHORITY_SECRET_REQUIRED')
            admission_fd = create_live_admission_socket(
                '/run/notebooklm-live-admission',
                grp.getgrnam('notebooklm-capability').gr_gid,
            )
            env['NOTEBOOKLM_LIVE_ADMISSION_FD'] = str(admission_fd)
            env['BRIDGE_NOTEBOOKLM_MCP_ENABLED'] = 'true'
            ttl = os.environ.get('BRIDGE_NOTEBOOKLM_CAPABILITY_TTL_MS', settings.get('BRIDGE_NOTEBOOKLM_CAPABILITY_TTL_MS'))
            if ttl:
                env['BRIDGE_NOTEBOOKLM_CAPABILITY_TTL_MS'] = ttl
    if service == 'agent-bridge' and os.environ.get('NOTIFY_SOCKET'):
        env['NOTIFY_SOCKET'] = os.environ['NOTIFY_SOCKET']
    os.initgroups(user.pw_name, user.pw_gid)
    os.setgid(user.pw_gid)
    os.setuid(user.pw_uid)
    if ctypes.CDLL(None).prctl(38, 1, 0, 0, 0) != 0:
        print('cannot apply no-new-privileges', file=sys.stderr)
        return 1
    try:
        os.execvpe(command[0], command, env)
    finally:
        if inherited_fd is not None:
            os.close(inherited_fd)
        if admission_fd is not None:
            os.close(admission_fd)
        if reviewer_fd is not None:
            os.close(reviewer_fd)


if __name__ == '__main__':
    sys.exit(main())
