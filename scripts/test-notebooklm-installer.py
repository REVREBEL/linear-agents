#!/usr/bin/env python3
import importlib.util
import json
import os
import pwd
import shutil
import stat
import subprocess
import tempfile
import tomllib
import unittest
from pathlib import Path

MODULE_PATH = Path(__file__).parent / 'linux/configure-notebooklm-agent-mcp.py'
SPEC = importlib.util.spec_from_file_location('notebooklm_installer', MODULE_PATH)
INSTALLER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INSTALLER)


class SecureInstallerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='abr132-installer-test-')
        self.root = Path(self.temp.name)
        self.backup = self.root / 'backup'
        INSTALLER.ensure_private_root_directory(self.backup, os.geteuid(), os.getegid())
        self.backup_fd = INSTALLER.open_directory_nofollow(self.backup)

    def tearDown(self):
        os.close(self.backup_fd)
        self.temp.cleanup()

    def test_rejects_symlinked_backup_directory_without_chmodding_target(self):
        outside = self.root / 'attacker-directory'
        outside.mkdir(mode=0o755)
        link = self.root / 'backup-link'
        link.symlink_to(outside, target_is_directory=True)
        before = stat.S_IMODE(outside.stat().st_mode)
        with self.assertRaises(OSError):
            INSTALLER.ensure_private_root_directory(link, os.geteuid(), os.getegid())
        self.assertEqual(stat.S_IMODE(outside.stat().st_mode), before)

    def test_rejects_symlinked_parent_directory(self):
        outside = self.root / 'outside'
        outside.mkdir()
        victim = outside / 'victim.json'
        victim.write_text('{"untouched": true}\n')
        link = self.root / 'target-parent'
        link.symlink_to(outside, target_is_directory=True)
        with self.assertRaises(OSError):
            INSTALLER.save_json(link / 'config.json', {'owned': True})
        self.assertEqual(json.loads(victim.read_text()), {'untouched': True})
        self.assertFalse((outside / 'config.json').exists())

    def test_rejects_symlinked_configuration_file_without_following_it(self):
        target_dir = self.root / 'target'
        target_dir.mkdir()
        victim = self.root / 'victim.json'
        victim.write_text('{"untouched": true}\n')
        (target_dir / 'settings.json').symlink_to(victim)
        with self.assertRaises(OSError):
            INSTALLER.save_json(target_dir / 'settings.json', {'owned': True})
        self.assertEqual(json.loads(victim.read_text()), {'untouched': True})

    def test_predictable_temporary_symlink_cannot_redirect_root_write(self):
        target_dir = self.root / 'target'
        target_dir.mkdir()
        victim = self.root / 'victim.json'
        victim.write_text('{"untouched": true}\n')
        (target_dir / '.abr132-predictable.tmp').symlink_to(victim)
        from unittest.mock import patch
        with patch.object(INSTALLER.secrets, 'token_hex', side_effect=['predictable', 'second']):
            INSTALLER.save_json(target_dir / 'settings.json', {'safe': True})
        self.assertEqual(json.loads(victim.read_text()), {'untouched': True})
        self.assertEqual(json.loads((target_dir / 'settings.json').read_text()), {'safe': True})

    def test_atomic_replace_wins_if_attacker_swaps_target_to_symlink_after_stat(self):
        target_dir = self.root / 'target'
        target_dir.mkdir()
        destination = target_dir / 'settings.json'
        destination.write_text('{"old": true}\n')
        victim = self.root / 'victim.json'
        victim.write_text('{"untouched": true}\n')
        original_replace = INSTALLER.os.replace
        swapped = False

        def race_replace(src, dst, *, src_dir_fd=None, dst_dir_fd=None):
            nonlocal swapped
            if dst == destination.name and dst_dir_fd is not None and not swapped:
                destination.unlink()
                destination.symlink_to(victim)
                swapped = True
            return original_replace(src, dst, src_dir_fd=src_dir_fd, dst_dir_fd=dst_dir_fd)

        INSTALLER.os.replace = race_replace
        try:
            INSTALLER.save_json(destination, {'safe': True})
        finally:
            INSTALLER.os.replace = original_replace
        self.assertTrue(swapped)
        self.assertFalse(destination.is_symlink())
        self.assertEqual(json.loads(destination.read_text()), {'safe': True})
        self.assertEqual(json.loads(victim.read_text()), {'untouched': True})

    def test_rejects_fifo_configuration_and_backup_sources_without_blocking(self):
        target_dir = self.root / 'fifo-target'
        target_dir.mkdir()
        target = target_dir / 'settings.json'
        os.mkfifo(target)
        with self.assertRaisesRegex(RuntimeError, 'CONFIGURATION_TARGET_NOT_REGULAR_FILE'):
            INSTALLER.save_json(target, {'unsafe': True})
        with self.assertRaisesRegex(RuntimeError, 'CONFIGURATION_TARGET_NOT_REGULAR_FILE'):
            INSTALLER.load_json(target, self.backup_fd)
        source_dir = self.root / 'fifo-source'
        source_dir.mkdir()
        source = source_dir / 'settings.json'
        os.mkfifo(source)
        with self.assertRaisesRegex(RuntimeError, 'CONFIGURATION_TARGET_NOT_REGULAR_FILE'):
            INSTALLER.backup(source, self.backup_fd)

    def test_backup_is_created_atomically_in_its_own_directory(self):
        source_dir = self.root / 'source'
        source_dir.mkdir()
        source = source_dir / 'settings.json'
        source.write_text('{\"original\": true}\n')
        INSTALLER.backup(source, self.backup_fd)
        backup = self.backup / (str(source).lstrip('/').replace('/', '__') + '.bak')
        self.assertEqual(backup.read_text(), '{\"original\": true}\n')
        self.assertEqual(stat.S_IMODE(backup.stat().st_mode), 0o600)
        self.assertEqual(list(self.backup.iterdir()), [backup])

    @unittest.skipUnless(os.geteuid() == 0 and shutil.which('setpriv'),
                         'requires root and setpriv to model an agent-owned directory')
    def test_agent_owned_directory_symlink_cannot_redirect_root_installer(self):
        try:
            agent = pwd.getpwnam('agent-bridge')
        except KeyError:
            self.skipTest('agent-bridge service identity is unavailable')
        self.root.chmod(0o755)
        target_dir = self.root / 'agent-owned'
        target_dir.mkdir(mode=0o700)
        victim = self.root / 'agent-owned-secret.json'
        victim.write_text('{"untouched": true}\n')
        os.chown(target_dir, agent.pw_uid, agent.pw_gid)
        os.chown(victim, agent.pw_uid, agent.pw_gid)
        os.chmod(victim, 0o600)
        link = target_dir / 'settings.json'
        subprocess.run([
            'setpriv', '--reuid=' + str(agent.pw_uid),
            '--regid=' + str(agent.pw_gid), '--clear-groups', '--',
            '/usr/bin/ln', '-s', str(victim), str(link),
        ], check=True, capture_output=True, text=True)
        with self.assertRaises(OSError):
            INSTALLER.save_json(link, {'root_write': True})
        self.assertTrue(link.is_symlink())
        self.assertEqual(victim.read_text(), '{"untouched": true}\n')

    def test_codex_cleanup_parses_all_valid_toml_key_forms(self):
        variants = [
            '[mcp_servers.notebooklm-mcp] # comment\nurl = "http://localhost"\n',
            '[mcp_servers.notebooklm-mcp]   ',
            '[mcp_servers.notebooklm-mcp.env]\nTOKEN = "test"\n',
            'mcp_servers = { notebooklm-mcp = { url = "http://localhost" } }\n',
            'mcp_servers."notebooklm-mcp".url = "http://localhost"\n',
        ]
        for content in variants:
            with self.subTest(content=content):
                expected = tomllib.loads(content)
                del expected['mcp_servers']['notebooklm-mcp']
                self.assertEqual(tomllib.loads(INSTALLER.remove_codex_notebooklm(content)), expected)

    def test_codex_cleanup_preserves_unrelated_semantics(self):
        content = """model = "example"
date = 2026-12-14
time = 13:25:00
[mcp_servers.notebooklm-mcp]
url = "http://localhost"
[mcp_servers.other]
command = "keep"
args = ["a", "b"]
[[profiles]]
name = "keep"
[features]
enabled = true
"""
        expected = tomllib.loads(content)
        del expected['mcp_servers']['notebooklm-mcp']
        self.assertEqual(tomllib.loads(INSTALLER.remove_codex_notebooklm(content)), expected)
        unchanged = '# preserve comments\n[other]\nvalue = true\n'
        self.assertEqual(INSTALLER.remove_codex_notebooklm(unchanged), unchanged)

    def test_new_file_is_private_and_atomically_written(self):
        target_dir = self.root / 'target'
        target_dir.mkdir()
        destination = target_dir / 'settings.json'
        INSTALLER.save_json(destination, {'safe': True}, mode=0o600)
        self.assertEqual(json.loads(destination.read_text()), {'safe': True})
        self.assertEqual(stat.S_IMODE(destination.stat().st_mode), 0o600)
        self.assertEqual(list(target_dir.iterdir()), [destination])


if __name__ == '__main__':
    unittest.main(verbosity=2)
