#!/usr/bin/env python3
import importlib.util
import grp
import os
import pwd
import shutil
import subprocess
import sys
import tempfile
import unittest
import json
from types import SimpleNamespace
from unittest.mock import patch
from pathlib import Path

MODULE_PATH = Path(__file__).parent / 'linux/op-service-exec.py'
SPEC = importlib.util.spec_from_file_location('op_service_exec', MODULE_PATH)
EXEC = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(EXEC)


class ServiceCredentialHandoffTests(unittest.TestCase):
    def test_reviewer_settings_and_sealed_credentials_are_forwarded(self):
        source = {key: 'fixture' for key in EXEC.SECRETS['agent-bridge']}
        source.update(CHATGPT_REVIEW_MODE='inbox', CHATGPT_REVIEW_MEMORY_ENABLED='true',
                      BRIDGE_VERIFIED_MEMORY_ENABLED='true', CHATGPT_REVIEW_LINEAR_USER_ID='fixture-user',
                      CHATGPT_REVIEW_GITHUB_LOGIN='fixture-reviewer',
                      CHATGPT_REVIEW_NOTIFY_MODE='linear', CHATGPT_REVIEW_LINEAR_TEAM_ID='fixture-team',
                      CHATGPT_REVIEW_INBOX_TOKEN='fixture-inbox-token',
                      CHATGPT_REVIEW_GITHUB_TOKEN='fixture-github-token', UNAPPROVED='secret')
        user = SimpleNamespace(pw_uid=1234, pw_gid=1234, pw_dir='/fixture', pw_name='agent-bridge')
        def mock_handoff(secret, label):
            self.assertEqual(label, 'chatgpt-reviewer')
            fd, writer = os.pipe()
            os.write(writer, secret.encode())
            os.close(writer)
            return fd
        def check_exec(command, args, env):
            for key in source:
                if key.startswith(('CHATGPT_REVIEW_', 'BRIDGE_VERIFIED_MEMORY_')) and not key.endswith('_TOKEN'):
                    self.assertEqual(env[key], source[key])
            self.assertNotIn('UNAPPROVED', env)
            fd = int(env['CHATGPT_REVIEW_CREDENTIAL_FD'])
            keys = ('CHATGPT_REVIEW_INBOX_TOKEN', 'CHATGPT_REVIEW_GITHUB_TOKEN')
            self.assertEqual(json.loads(os.read(fd, 4096)), {key: source[key] for key in keys})
            for key in keys:
                self.assertNotIn(key, env)
        with patch.dict(os.environ, source, clear=True), patch.object(sys, 'argv', ['exec', 'agent-bridge', '--', 'fixture']), \
             patch.object(os, 'geteuid', return_value=0), patch.object(pwd, 'getpwnam', return_value=user), \
             patch.object(os, 'initgroups'), patch.object(os, 'setgid'), patch.object(os, 'setuid'), \
             patch.object(EXEC.ctypes, 'CDLL', return_value=SimpleNamespace(prctl=lambda *args: 0)), \
             patch.object(EXEC, 'create_inherited_secret_fd', side_effect=mock_handoff) as handoff, \
             patch.object(os, 'execvpe', side_effect=check_exec) as execute:
            EXEC.main()
            execute.assert_called_once()
            handoff.assert_called_once()

    def test_authority_secret_is_handed_off_by_inheritable_memfd(self):
        secret = 'unit-test-secret-not-an-environment-value'
        fd = EXEC.create_inherited_secret_fd(secret)
        try:
            self.assertTrue(os.get_inheritable(fd))
            self.assertEqual(os.read(fd, 4096).decode(), secret)
            with self.assertRaises(OSError):
                os.write(fd, b'agent-modified-secret')
        finally:
            os.close(fd)

    def test_authority_service_can_drop_privileges_before_capability_bounding(self):
        unit = (Path(__file__).parent / 'linux/systemd/notebooklm-authority.service').read_text()
        self.assertIn('User=root', unit)
        self.assertNotIn('RuntimeDirectory=notebooklm-authority', unit)
        self.assertIn('ProtectHome=read-only', unit)
        self.assertIn('/usr/bin/unshare --net', unit)
        self.assertIn('RestrictNamespaces=net', unit)
        self.assertIn('ExecStartPost=', unit)
        self.assertIn('-- /usr/bin/node ', unit)
        tmpfiles = (Path(__file__).parent / 'linux/systemd/notebooklm-bridge.tmpfiles.conf').read_text()
        self.assertIn('d /run/notebooklm-authority 0750 notebooklm-authority agent-bridge -', tmpfiles)
        self.assertIn('d /run/notebooklm-live-admission 0750 root notebooklm-capability -', tmpfiles)
        self.assertIn('op-service-exec notebooklm-authority --', unit)
        self.assertNotRegex(unit, r'(?m)^CapabilityBoundingSet=')

    def test_installer_excludes_bridge_from_capability_group_and_store_writes(self):
        installer = (Path(__file__).parent / 'linux/install-notebooklm-relay.sh').read_text()
        self.assertIn('gpasswd -M notebooklm-authority,notebooklm-relay notebooklm-capability', installer)
        self.assertIn('systemctl disable notebooklm-authority.service', installer)
        self.assertNotIn('systemctl enable notebooklm-authority.service', installer)
        self.assertIn('systemctl stop "$unit"', installer)
        self.assertIn('find -P "$STORE" -type f -links +1 -print -quit', installer)
        self.assertIn('! -type d ! -type f -print -quit', installer)
        self.assertIn('ReadWritePaths=/opt/state/services/agent-bridge /var/lib/agent-bridge/worktrees', installer)
        self.assertNotIn('ReadWritePaths=/opt/state/services/agent-bridge /var/lib/agent-bridge/worktrees /opt/state/notebooklm-capabilities', installer)

    @unittest.skipUnless(os.geteuid() == 0 and shutil.which('setpriv'),
                         'requires root and setpriv to test deployed service identities')
    def test_agent_bridge_cannot_read_create_or_modify_capability_records(self):
        try:
            agent = pwd.getpwnam('agent-bridge')
            bridge_ops = grp.getgrnam('bridge-ops')
            capability = grp.getgrnam('notebooklm-capability')
        except KeyError:
            self.skipTest('deployed Agent Bridge groups are unavailable')
        with tempfile.TemporaryDirectory(prefix='abr132-capability-boundary-') as root:
            os.chmod(root, 0o755)
            store = Path(root) / 'capabilities'
            store.mkdir(mode=0o700)
            os.chown(store, 65534, capability.gr_gid)
            os.chmod(store, 0o2750)
            record = store / 'capability.json'
            record.write_text('{"owner":"authority"}\n')
            os.chown(record, 65534, capability.gr_gid)
            os.chmod(record, 0o640)
            code = (
                'import pathlib,sys\n'
                'for op in ("read", "modify", "create"):\n'
                ' p=pathlib.Path(sys.argv[1] if op != "create" else sys.argv[2])\n'
                ' try:\n'
                '  p.read_text() if op == "read" else p.write_text("agent")\n'
                '  sys.exit(10)\n'
                ' except OSError as e:\n'
                '  if e.errno not in (13,1): raise\n'
            )
            result = subprocess.run([
                'setpriv', '--reuid=' + str(agent.pw_uid),
                '--regid=' + str(agent.pw_gid),
                '--groups=' + str(bridge_ops.gr_gid), '--inh-caps=-all',
                '--bounding-set=-all', '--', sys.executable, '-c', code,
                str(record), str(store / 'new.json'),
            ], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(record.read_text(), '{"owner":"authority"}\n')
            self.assertFalse((store / 'new.json').exists())

    @unittest.skipUnless(os.geteuid() == 0 and shutil.which('setpriv'),
                         'requires root and setpriv to test deployed service identities')
    def test_relay_identity_can_read_but_cannot_create_or_modify_capability_records(self):
        try:
            relay = pwd.getpwnam('notebooklm-relay')
            capability = grp.getgrnam('notebooklm-capability')
        except KeyError:
            self.skipTest('deployed NotebookLM relay identity is unavailable')
        with tempfile.TemporaryDirectory(prefix='abr132-relay-boundary-') as root:
            os.chmod(root, 0o755)
            store = Path(root) / 'capabilities'
            store.mkdir(mode=0o700)
            os.chown(store, 65534, capability.gr_gid)
            os.chmod(store, 0o2750)
            record = store / 'capability.json'
            record.write_text('{"owner":"authority"}\n')
            os.chown(record, 65534, capability.gr_gid)
            os.chmod(record, 0o640)
            code = (
                'import pathlib,sys\n'
                'p=pathlib.Path(sys.argv[1]); assert p.read_text()=="{\\"owner\\":\\"authority\\"}\\n"\n'
                'for q in (p,pathlib.Path(sys.argv[2])):\n'
                ' try: q.write_text("relay")\n'
                ' except OSError as e:\n'
                '  if e.errno not in (13,1): raise\n'
                ' else: sys.exit(10)\n'
            )
            result = subprocess.run([
                'setpriv', '--reuid=' + str(relay.pw_uid),
                '--regid=' + str(relay.pw_gid),
                '--groups=' + str(capability.gr_gid), '--inh-caps=-all',
                '--bounding-set=-all', '--', sys.executable, '-c', code,
                str(record), str(store / 'new.json'),
            ], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(record.read_text(), '{"owner":"authority"}\n')
            self.assertFalse((store / 'new.json').exists())

    @unittest.skipUnless(os.geteuid() == 0 and shutil.which('setpriv'),
                         'requires root and setpriv')
    def test_root_owned_live_admission_socket_cannot_be_replaced_by_agent(self):
        agent = pwd.getpwnam('nobody')
        with tempfile.TemporaryDirectory(prefix='abr132-admission-') as root:
            os.chmod(root, 0o755)
            fd = EXEC.create_live_admission_socket(root, agent.pw_gid)
            try:
                socket_path = Path(root) / 'validate.sock'
                self.assertEqual(socket_path.stat().st_uid, 0)
                code = ('import os,sys\n'
                        'try: os.unlink(sys.argv[1]); sys.exit(1)\n'
                        'except PermissionError: sys.exit(0)\n')
                result = subprocess.run([
                    'setpriv', '--reuid=' + str(agent.pw_uid),
                    '--regid=' + str(agent.pw_gid), '--clear-groups',
                    '--inh-caps=-all', '--bounding-set=-all', '--',
                    sys.executable, '-c', code, str(socket_path),
                ], check=False)
                self.assertEqual(result.returncode, 0)
                self.assertTrue(socket_path.is_socket())
            finally:
                os.close(fd)

    @unittest.skipUnless(os.geteuid() == 0, 'requires root-owned config')
    def test_read_only_notebooklm_settings_before_privilege_drop(self):
        with tempfile.TemporaryDirectory() as root:
            config = Path(root) / 'runtime.env'
            config.write_text('OTHER_SETTING=not-forwarded\nBRIDGE_NOTEBOOKLM_MCP_ENABLED=true\nBRIDGE_NOTEBOOKLM_CAPABILITY_TTL_MS="60000"\n')
            config.chmod(0o640)
            self.assertEqual(EXEC.notebooklm_runtime_settings(config), {
                'BRIDGE_NOTEBOOKLM_MCP_ENABLED': 'true',
                'BRIDGE_NOTEBOOKLM_CAPABILITY_TTL_MS': '60000',
            })
            config.chmod(0o666)
            with self.assertRaises(RuntimeError):
                EXEC.notebooklm_runtime_settings(config)
            link = Path(root) / 'link'
            link.symlink_to(config)
            with self.assertRaises(OSError):
                EXEC.notebooklm_runtime_settings(link)

    def test_agent_subprocess_does_not_inherit_authority_secret_fd(self):
        fd = EXEC.create_inherited_secret_fd('unit-test-secret')
        try:
            code = 'import os,sys\ntry: os.fstat(int(sys.argv[1])); sys.exit(1)\nexcept OSError: sys.exit(0)'
            result = subprocess.run(
                [sys.executable, '-c', code, str(fd)],
                close_fds=True, check=False,
            )
            self.assertEqual(result.returncode, 0)
        finally:
            os.close(fd)


if __name__ == '__main__':
    unittest.main(verbosity=2)
