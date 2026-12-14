#!/usr/bin/python3
"""Drop privileges and expose only approved service credentials."""
import ctypes
import fcntl
import os
import pwd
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


def create_inherited_secret_fd(secret):
    """Pass a secret to the Bridge process without placing it in child env."""
    if not hasattr(os, 'memfd_create'):
        raise RuntimeError('MEMFD_SECRET_HANDOFF_UNAVAILABLE')
    fd = os.memfd_create('notebooklm-authority', os.MFD_ALLOW_SEALING)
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
    if service == 'agent-bridge':
        secret = os.environ.get('NOTEBOOKLM_AUTHORITY_SECRET')
        if secret:
            inherited_fd = create_inherited_secret_fd(secret)
            env['NOTEBOOKLM_AUTHORITY_FD'] = str(inherited_fd)
            env['NOTEBOOKLM_AUTHORITY_SOCKET'] = '/run/notebooklm-authority/authority.sock'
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


if __name__ == '__main__':
    sys.exit(main())
