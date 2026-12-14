#!/usr/bin/env python3
"""Install agent-scoped NotebookLM MCP configuration without following links."""
import datetime
import grp
import json
import os
import pwd
import secrets
import shutil
import stat
import tomllib
from pathlib import Path

BACKUP = Path('/opt/backup/abr-132-notebooklm')
TOOLS = [
    'notebook_list', 'notebook_describe', 'source_list', 'source_read',
    'source_search', 'chat_ask', 'chat_start', 'chat_status', 'chat_cancel',
]
RELAY_SOCKET = '/run/notebooklm-relay/mcp.sock'
STDIO = '/opt/services/notebooklm-relay/notebooklm-stdio-client.mjs'
NODE = '/opt/bin/node'
GEMINI_HOME = Path('/opt/state/agents/gemini')
GEMINI_SETTINGS = GEMINI_HOME / '.gemini/settings.json'
ANTIGRAVITY_MCP = GEMINI_HOME / '.gemini/config/mcp_config.json'
OPENCODE_SESSION = Path('/opt/state/agents/chatgpt-cli/notebooklm-session.json')


def toml_string(value):
    return json.dumps(value, ensure_ascii=False).replace(chr(127), r'\u007f')


def toml_value(value):
    if isinstance(value, str):
        return toml_string(value)
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (int, float)):
        return repr(value)
    if isinstance(value, (datetime.date, datetime.time)):
        return value.isoformat()
    if isinstance(value, list):
        return '[' + ', '.join(toml_value(item) for item in value) + ']'
    if isinstance(value, dict):
        return '{ ' + ', '.join(toml_string(key) + ' = ' + toml_value(item)
                                for key, item in value.items()) + ' }'
    raise TypeError('UNSUPPORTED_TOML_VALUE')


def remove_codex_notebooklm(content):
    """Remove the exact parsed key and verify unrelated values round-trip."""
    parsed = tomllib.loads(content)
    servers = parsed.get('mcp_servers')
    if not isinstance(servers, dict) or 'notebooklm-mcp' not in servers:
        return content
    del servers['notebooklm-mcp']
    lines = []

    def emit_table(table, path=()):
        if path:
            lines.append('[' + '.'.join(toml_string(key) for key in path) + ']')
        for key, value in table.items():
            if not isinstance(value, dict):
                lines.append(toml_string(key) + ' = ' + toml_value(value))
        for key, value in table.items():
            if isinstance(value, dict):
                if lines:
                    lines.append('')
                emit_table(value, path + (key,))

    emit_table(parsed)
    updated = '\n'.join(lines) + '\n'
    # repr also compares nan values, which are unequal to themselves.
    if repr(tomllib.loads(updated)) != repr(parsed):
        # Table emission groups values before subtables; compare canonical data
        # rather than depending on insertion order in the original document.
        def canonical(value):
            if isinstance(value, dict):
                return {key: canonical(value[key]) for key in sorted(value)}
            if isinstance(value, list):
                return [canonical(item) for item in value]
            return value
        if repr(canonical(tomllib.loads(updated))) != repr(canonical(parsed)):
            raise RuntimeError('CODEX_TOML_ROUNDTRIP_FAILED')
    return updated


def open_directory_nofollow(directory, *, create=False, mode=0o755):
    """Open an absolute directory by dirfd traversal, refusing every symlink."""
    directory = Path(directory)
    if not directory.is_absolute() or '..' in directory.parts:
        raise RuntimeError('UNSAFE_DIRECTORY_PATH')
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open('/', flags)
    try:
        for part in directory.parts[1:]:
            try:
                next_fd = os.open(part, flags, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                try:
                    os.mkdir(part, mode, dir_fd=fd)
                except FileExistsError:
                    pass
                next_fd = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        return fd
    except Exception:
        os.close(fd)
        raise


def ensure_private_root_directory(directory, owner=0, group=0):
    fd = open_directory_nofollow(directory, create=True, mode=0o700)
    try:
        info = os.fstat(fd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner:
            raise RuntimeError('SECURE_DIRECTORY_OWNER_MISMATCH')
        os.fchown(fd, owner, group)
        os.fchmod(fd, 0o700)
    finally:
        os.close(fd)


def _open_regular_at(directory_fd, name, flags):
    fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                 dir_fd=directory_fd)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode):
        os.close(fd)
        raise RuntimeError('CONFIGURATION_TARGET_NOT_REGULAR_FILE')
    return fd, info


def _new_temp_file(directory_fd):
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
    for _ in range(20):
        name = '.abr132-' + secrets.token_hex(16) + '.tmp'
        try:
            fd = os.open(name, flags, 0o600, dir_fd=directory_fd)
            return name, fd
        except FileExistsError:
            continue
    raise RuntimeError('SECURE_TEMP_FILE_ALLOCATION_FAILED')


def backup(path, backup_fd):
    path = Path(path)
    source_dir_fd = open_directory_nofollow(path.parent)
    try:
        try:
            source_fd, _ = _open_regular_at(source_dir_fd, path.name, os.O_RDONLY)
        except FileNotFoundError:
            return
        target_name = str(path).lstrip('/').replace('/', '__') + '.bak'
        try:
            existing_fd, _ = _open_regular_at(backup_fd, target_name, os.O_RDONLY)
        except FileNotFoundError:
            existing_fd = None
        if existing_fd is not None:
            os.close(existing_fd)
            os.close(source_fd)
            return
        try:
            temporary_name, target_fd = _new_temp_file(backup_fd)
        except Exception:
            os.close(source_fd)
            raise
        try:
            os.fchown(target_fd, os.geteuid(), os.getegid())
            os.fchmod(target_fd, 0o600)
            with os.fdopen(source_fd, 'rb') as source, os.fdopen(target_fd, 'wb') as target:
                shutil.copyfileobj(source, target)
                target.flush()
                os.fsync(target.fileno())
            os.replace(temporary_name, target_name,
                       src_dir_fd=backup_fd, dst_dir_fd=backup_fd)
            os.fsync(backup_fd)
        finally:
            try:
                os.unlink(temporary_name, dir_fd=backup_fd)
            except FileNotFoundError:
                pass
    finally:
        os.close(source_dir_fd)


def load_json(path, backup_fd):
    path = Path(path)
    directory_fd = open_directory_nofollow(path.parent, create=True)
    try:
        try:
            fd, _ = _open_regular_at(directory_fd, path.name, os.O_RDONLY)
        except FileNotFoundError:
            return {}
        with os.fdopen(fd, 'r', encoding='utf-8') as source:
            data = json.load(source)
        backup(path, backup_fd)
        if not isinstance(data, dict):
            raise RuntimeError('CONFIGURATION_ROOT_MUST_BE_OBJECT')
        return data
    finally:
        os.close(directory_fd)


def load_text(path, backup_fd):
    path = Path(path)
    directory_fd = open_directory_nofollow(path.parent)
    try:
        try:
            fd, _ = _open_regular_at(directory_fd, path.name, os.O_RDONLY)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, 'r', encoding='utf-8') as source:
            content = source.read()
        backup(path, backup_fd)
        return content
    finally:
        os.close(directory_fd)


def save_content(path, content, *, mode=None, owner=None, group=None):
    path = Path(path)
    target_dir_fd = open_directory_nofollow(path.parent, create=True)
    temporary_name = None
    try:
        try:
            existing_fd, existing = _open_regular_at(
                target_dir_fd, path.name, os.O_RDONLY,
            )
            os.close(existing_fd)
            uid = existing.st_uid if owner is None else owner
            gid = existing.st_gid if group is None else group
            final_mode = (existing.st_mode & 0o777) if mode is None else mode
        except FileNotFoundError:
            uid = os.geteuid() if owner is None else owner
            gid = os.getegid() if group is None else group
            final_mode = 0o600 if mode is None else mode

        temporary_name, fd = _new_temp_file(target_dir_fd)
        os.fchown(fd, uid, gid)
        os.fchmod(fd, final_mode)
        with os.fdopen(fd, 'w', encoding='utf-8') as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        # Create the random exclusive temporary in the pinned destination
        # directory so replacement is atomic even across separate mounts.
        os.replace(temporary_name, path.name,
                   src_dir_fd=target_dir_fd, dst_dir_fd=target_dir_fd)
        os.fsync(target_dir_fd)
    finally:
        if temporary_name is not None:
            try:
                os.unlink(temporary_name, dir_fd=target_dir_fd)
            except FileNotFoundError:
                pass
        os.close(target_dir_fd)


def save_json(path, data, mode=None, owner=None, group=None):
    save_content(path, json.dumps(data, indent=2) + '\n',
                 mode=mode, owner=owner, group=group)


def configure(backup_fd):
    gemini_system = Path('/etc/gemini-cli/settings.json')
    system_data = load_json(gemini_system, backup_fd)
    system_servers = system_data.get('mcpServers')
    if isinstance(system_servers, dict):
        system_servers.pop('notebooklm-mcp', None)
    save_json(gemini_system, system_data, mode=0o644, owner=0, group=0)

    gemini_user = load_json(GEMINI_SETTINGS, backup_fd)
    gemini_user.setdefault('mcpServers', {})['notebooklm-mcp'] = {
        'command': NODE, 'args': [STDIO],
        'env': {'NOTEBOOKLM_MCP_SOCKET': RELAY_SOCKET,
                'NOTEBOOKLM_MCP_TOKEN': '$NOTEBOOKLM_MCP_TOKEN'},
        'includeTools': TOOLS, 'timeout': 180000,
    }
    save_json(GEMINI_SETTINGS, gemini_user, mode=0o600,
              owner=pwd.getpwnam('agent-bridge').pw_uid,
              group=grp.getgrnam('agent-bridge').gr_gid)

    agy_data = load_json(ANTIGRAVITY_MCP, backup_fd)
    agy_data.setdefault('mcpServers', {})['notebooklm-mcp'] = {
        'command': NODE, 'args': [STDIO],
        'env': {'NOTEBOOKLM_MCP_SOCKET': RELAY_SOCKET},
    }
    save_json(ANTIGRAVITY_MCP, agy_data, mode=0o600,
              owner=pwd.getpwnam('agent-bridge').pw_uid,
              group=grp.getgrnam('agent-bridge').gr_gid)

    save_json(OPENCODE_SESSION, {
        'mcp': {'servers': {'notebooklm-mcp': {
            'type': 'local', 'command': [NODE, STDIO],
            'cwd': '/opt/services/notebooklm-relay',
            'environment': {
                'NOTEBOOKLM_MCP_SOCKET': RELAY_SOCKET,
                'NOTEBOOKLM_MCP_TOKEN': '{env:NOTEBOOKLM_MCP_TOKEN}',
            },
            'disabled': False, 'protocol': 'legacy',
            'timeout': {'startup': 45000, 'catalog': 30000, 'execution': 180000},
        }}}
    }, mode=0o600,
       owner=pwd.getpwnam('agent-bridge').pw_uid,
       group=grp.getgrnam('agent-bridge').gr_gid)

    opencode_global = Path('/opt/config/opencode/opencode.json')
    opencode_data = load_json(opencode_global, backup_fd)
    global_mcp = opencode_data.get('mcp')
    if isinstance(global_mcp, dict):
        global_mcp.pop('notebooklm-mcp', None)
        if isinstance(global_mcp.get('servers'), dict):
            global_mcp['servers'].pop('notebooklm-mcp', None)
    save_json(opencode_global, opencode_data)

    for path in [Path('/opt/state/agents/codex/config.toml'),
                 Path('/etc/codex/requirements.toml')]:
        content = load_text(path, backup_fd)
        if content is None:
            continue
        updated = remove_codex_notebooklm(content)
        if updated != content:
            save_content(path, updated)

    for path in [Path('/opt/config/qwen-code/settings.json'),
                 Path('/opt/state/agents/kilo/kilo/kilo.json')]:
        if not path.exists():
            continue
        data = load_json(path, backup_fd)
        servers = data.get('mcpServers')
        if isinstance(servers, dict):
            servers.pop('notebooklm-mcp', None)
        mcp = data.get('mcp')
        if isinstance(mcp, dict):
            mcp.pop('notebooklm-mcp', None)
            nested_servers = mcp.get('servers')
            if isinstance(nested_servers, dict):
                nested_servers.pop('notebooklm-mcp', None)
        save_json(path, data)


def main():
    ensure_private_root_directory(BACKUP)
    backup_fd = open_directory_nofollow(BACKUP)
    try:
        configure(backup_fd)
    finally:
        os.close(backup_fd)
    print('NotebookLM agent MCP configuration installed.')
    print('Gemini and Antigravity use /opt/state/agents/gemini as their agent HOME.')
    print('OpenCode v2 receives its authenticated local stdio adapter only for a job-scoped session.')
    print('System-wide and unsupported direct NotebookLM MCP entries were removed.')


if __name__ == '__main__':
    main()
