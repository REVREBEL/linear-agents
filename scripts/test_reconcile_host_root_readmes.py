"""ABR-69: exercise reviewed host-only README reconciliation in temporary roots."""
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "host_readme_reconciler", HERE / "scripts/reconcile-host-root-readmes.py"
)
reconcile = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(reconcile)


class HostRootReadmeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "opt"
        self.root.mkdir()
        for folder in reconcile.DOCS:
            (self.root / reconcile.CANONICAL_FOLDERS.get(folder, folder)).mkdir(parents=True, exist_ok=True)
        self.sources = reconcile.reviewed_sources()

    def test_canonical_nested_destinations_never_recreate_retired_roots(self):
        mapping = {"agents": "tools/agents", "agent-tools": "tools/agent-tools",
                   "global-tools": "tools/global-tools", "docker": "config/docker-reference",
                   "scripts": "tools/scripts"}
        self.assertEqual(reconcile.CANONICAL_FOLDERS, mapping)
        expected = set(mapping)
        targets = reconcile.destinations(self.root)
        self.assertEqual(reconcile.install_host(self.root, self.sources), 0)
        for name, target in targets.items():
            self.assertEqual(target, self.root /
                reconcile.CANONICAL_FOLDERS.get(name, name) / "README.md")
        self.assertFalse(any((self.root / key).exists() for key in expected))

    def test_reviewed_sources_have_expected_context_ids(self):
        self.assertEqual(set(self.sources), set(reconcile.DOCS))
        for folder, data in self.sources.items():
            self.assertIn(reconcile.DOCS[folder].encode(), data)
            self.assertIn(b"<!-- Managed source:", data)

    def test_fresh_host_check_reports_missing(self):
        self.assertEqual(reconcile.check_host(self.root, self.sources), 1)

    def test_install_and_idempotent_check(self):
        self.assertEqual(reconcile.install_host(self.root, self.sources), 0)
        self.assertEqual(reconcile.check_host(self.root, self.sources), 0)
        self.assertEqual(reconcile.install_host(self.root, self.sources), 0)
        for folder in reconcile.DOCS:
            self.assertEqual(list((self.root / reconcile.CANONICAL_FOLDERS.get(folder, folder)).glob("README.md.backup-*")), [])

    def test_preserve_backup_mode_on_managed_drift(self):
        reconcile.install_host(self.root, self.sources)
        target = self.root / reconcile.CANONICAL_FOLDERS["agents"] / "README.md"
        altered = target.read_text() + "\nLocal reviewed update pending\n"
        target.write_text(altered)
        os.chmod(target, 0o640)
        self.assertEqual(reconcile.check_host(self.root, self.sources), 1)
        reconcile.install_host(self.root, self.sources)
        self.assertEqual(target.read_bytes(), self.sources["agents"])
        self.assertEqual(target.stat().st_mode & 0o777, 0o640)
        backups = list(target.parent.glob("README.md.backup-*"))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(), altered)

    def test_refuse_unmanaged_file_before_any_writes(self):
        (self.root / reconcile.CANONICAL_FOLDERS["global-tools"] / "README.md").write_text("# Not managed\n")
        with self.assertRaisesRegex(ValueError, "unmanaged host README"):
            reconcile.install_host(self.root, self.sources)
        self.assertFalse((self.root / reconcile.CANONICAL_FOLDERS["agents"] / "README.md").exists())

    def test_refuse_symlink_target_and_parent(self):
        (self.root / reconcile.CANONICAL_FOLDERS["agents"] / "README.md").symlink_to(self.root / reconcile.CANONICAL_FOLDERS["global-tools"])
        with self.assertRaisesRegex(ValueError, "non-regular or symlink"):
            reconcile.install_host(self.root, self.sources)
        (self.root / reconcile.CANONICAL_FOLDERS["agents"] / "README.md").unlink()
        (self.root / reconcile.CANONICAL_FOLDERS["agents"]).rmdir()
        (self.root / reconcile.CANONICAL_FOLDERS["agents"]).symlink_to(self.root / reconcile.CANONICAL_FOLDERS["global-tools"], target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "real host root"):
            reconcile.install_host(self.root, self.sources)

    def test_refuses_intermediate_symlink_without_any_writes(self):
        tools = self.root / "tools"
        moved = self.root / "actual-tools"
        tools.rename(moved)
        tools.symlink_to(moved, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symlink ancestors"):
            reconcile.install_host(self.root, self.sources)
        self.assertFalse((moved / "agents" / "README.md").exists())
        self.assertFalse((moved / "agent-tools" / "README.md").exists())

    def test_legacy_managed_copy_is_backed_up_and_retired(self):
        oldroot = self.root / "agents"
        oldroot.mkdir()
        legacy = oldroot / "README.md"
        legacy.write_bytes(self.sources["agents"])
        self.assertEqual(reconcile.check_host(self.root, self.sources), 1)
        self.assertEqual(reconcile.install_host(self.root, self.sources), 0)
        self.assertFalse(legacy.exists())
        self.assertTrue(any((self.root / "backup" / "host-readmes-retired").glob(
            "agents.README.*.md")))
        self.assertEqual(reconcile.check_host(self.root, self.sources), 0)

    def test_unmanaged_legacy_copy_refused_before_writes(self):
        legacy = self.root / "agents"
        legacy.mkdir()
        (legacy / "README.md").write_text("# Local owner document")
        with self.assertRaisesRegex(ValueError, "unmanaged legacy"):
            reconcile.install_host(self.root, self.sources)
        self.assertFalse((self.root / "tools" / "agents" / "README.md").exists())

    def test_replacement_failure_restores_prior_canonical_files(self):
        first = self.root / reconcile.CANONICAL_FOLDERS["agents"] / "README.md"
        first.write_bytes(self.sources["agents"] + b"\nOriginal reviewed version\n")
        original = first.read_bytes()
        actual = reconcile.os.replace
        calls = [0]
        def fail_on_second(src, target):
            calls[0] += 1
            if calls[0] == 2:
                raise OSError("injected second replacement failure")
            return actual(src, target)
        with mock.patch.object(reconcile.os,"replace",side_effect=fail_on_second):
            with self.assertRaisesRegex(OSError,"injected second"):
                reconcile.install_host(self.root, self.sources)
        self.assertEqual(first.read_bytes(), original)
        self.assertFalse((self.root / "tools" / "agent-tools" / "README.md").exists())


    def test_failure_during_retirement_restores_earlier_legacy_readmes(self):
        legacy = []
        for folder in ("agents", "agent-tools"):
            directory = self.root / folder
            directory.mkdir(mode=0o700)
            item = directory / "README.md"
            item.write_bytes(self.sources[folder])
            item.chmod(0o640)
            legacy.append(item)
        copy = reconcile.shutil.copy2
        calls = [0]
        def fail_second(source, target, *args, **kwargs):
            if Path(source) in legacy:
                calls[0] += 1
                if calls[0] == 2:
                    raise OSError("injected retirement failure")
            return copy(source, target, *args, **kwargs)
        with mock.patch.object(reconcile.shutil, "copy2", side_effect=fail_second):
            with self.assertRaisesRegex(OSError, "injected retirement failure"):
                reconcile.install_host(self.root, self.sources)
        for folder, item in zip(("agents", "agent-tools"), legacy):
            self.assertEqual(item.read_bytes(), self.sources[folder])
            self.assertEqual(item.stat().st_mode & 0o777, 0o640)
            self.assertEqual(item.parent.stat().st_mode & 0o777, 0o700)
        self.assertFalse((self.root / "tools/agents/README.md").exists())

    def test_does_not_touch_neighboring_runtime_files(self):
        sentinel = self.root / reconcile.CANONICAL_FOLDERS["agents"] / "private-runtime-sentinel"
        sentinel.write_text("keep this unchanged")
        reconcile.install_host(self.root, self.sources)
        self.assertEqual(sentinel.read_text(), "keep this unchanged")
        self.assertEqual(sorted((self.root / reconcile.CANONICAL_FOLDERS["agents"]).iterdir()),
                         sorted([sentinel, self.root / reconcile.CANONICAL_FOLDERS["agents"] / "README.md"]))


if __name__ == "__main__":
    unittest.main()
