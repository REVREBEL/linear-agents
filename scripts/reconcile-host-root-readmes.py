#!/usr/bin/env python3
"""Validate, compare, or explicitly install the 14 reviewed canonical /opt READMEs.

The installed files are documentation only. No agent execution, host settings,
authentication, services or toolchain files are modified.
"""
import argparse
import json
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile
import time

import yaml
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[1]
SOURCE_ROOT = ROOT / "templates/context/host-roots"
DEFAULT_HOST_ROOT = Path("/opt")
DOCS = {
    "agents": "host.agent-runtimes",
    "agent-tools": "host.agent-tools",
    "global-tools": "host.global-tools",
    "bin": "host.bin",
    "tools": "host.tools",
    "services": "host.services",
    "config": "host.config",
    "state": "host.state",
    "workspaces": "host.workspaces",
    "cache": "host.cache",
    "secrets": "host.secrets",
    "docker": "host.docker",
    "backup": "host.backup",
    "scripts": "host.scripts",

}

# Preserve stable document identifiers while locating them in the nine
# canonical /opt buckets. Retired top-level compatibility links are not roots.
CANONICAL_FOLDERS = {
    "agents": "tools/agents",
    "agent-tools": "tools/agent-tools",
    "global-tools": "tools/global-tools",
    "docker": "config/docker-reference",
    "scripts": "tools/scripts",
}


def fail(message):
    raise ValueError(message)


def reviewed_sources():
    """Load and schema-check Git sources without accessing host-private state."""
    manifest = yaml.safe_load((ROOT / ".agents/context.yaml").read_text(encoding="utf-8"))
    schema = json.loads(
        (ROOT / "templates/context/context-frontmatter.schema.json").read_text(encoding="utf-8")
    )
    Draft202012Validator.check_schema(schema)
    sources = {}
    for folder, doc_id in DOCS.items():
        source = SOURCE_ROOT / folder / "README.md"
        if source.is_symlink() or not source.is_file():
            fail(f"Missing or unsafe reviewed source: {source}")
        content = source.read_text(encoding="utf-8")
        marker = f"<!-- Managed source: templates/context/host-roots/{folder}/README.md -->"
        if not content.startswith("---\n") or "\n---\n" not in content[4:] or marker not in content:
            fail(f"Missing frontmatter or management marker: {source}")
        context = yaml.safe_load(content[4:].split("\n---\n", 1)[0])
        Draft202012Validator(schema).validate(context)
        if context["context"]["id"] != doc_id:
            fail(f"Incorrect context ID in {source}")
        for dep in context["context"]["requires"]:
            if dep == doc_id or dep not in manifest["documents"]:
                fail(f"Unknown or self-referential dependency in {source}: {dep}")
        locator = manifest["documents"].get(doc_id)
        expected_root = "host-" + folder
        if (not isinstance(locator, dict) or locator.get("root") != expected_root
                or locator.get("path") != "README.md" or
                locator.get("source", f"templates/context/host-roots/{folder}/README.md") !=
                f"templates/context/host-roots/{folder}/README.md"):
            fail(f"Host document alias mismatch: {doc_id}")
        sources[folder] = content.encode("utf-8")
    return sources


def destinations(root, *, allow_missing=False):
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        fail(f"Expected an existing real host parent directory: {root}")
    targets = {}
    for folder in DOCS:
        relative = Path(CANONICAL_FOLDERS.get(folder, folder))
        if relative.is_absolute() or ".." in relative.parts:
            fail(f"Unsafe canonical root mapping: {folder}")
        parent = root
        for component in relative.parts:
            parent = parent / component
            if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
                fail(f"Expected a real host root without symlink ancestors: {parent}")
        if not parent.exists():
            if allow_missing:
                targets[folder] = parent / "README.md"
                continue
            fail(f"Required host root absent for installation: {parent}")
        target = parent / "README.md"
        if target.is_symlink() or (target.exists() and not target.is_file()):
            fail(f"Refusing non-regular or symlink README: {target}")
        targets[folder] = target
    return targets


def retired_managed_readmes(root, *, fail_unmanaged=False):
    """Locate only real, formerly managed files (never follow alias symlinks)."""
    retired = {}
    for folder in CANONICAL_FOLDERS:
        oldroot = root / folder
        if oldroot.is_symlink() or not oldroot.is_dir():
            continue
        oldfile = oldroot / "README.md"
        if oldfile.is_symlink() or (oldfile.exists() and not oldfile.is_file()):
            fail(f"Unsafe legacy host README: {oldfile}")
        if not oldfile.exists():
            continue
        marker = f"<!-- Managed source: templates/context/host-roots/{folder}/README.md -->".encode()
        if marker not in oldfile.read_bytes():
            if fail_unmanaged:
                fail(f"Refusing unmanaged legacy host README: {oldfile}")
            continue
        retired[folder] = oldfile
    return retired


def check_host(root, sources):
    different = 0
    for folder, target in destinations(root, allow_missing=True).items():
        expected = sources[folder]
        if not target.exists():
            print(f"MISSING: {target}")
            different += 1
        elif target.read_bytes() != expected:
            print(f"DRIFT: {target}")
            different += 1
        else:
            print(f"MATCH: {target}")
    for folder, old in retired_managed_readmes(root).items():
        print(f"DRIFT: obsolete managed README at {old}")
        different += 1
    return 1 if different else 0


def _install_host_locked(root, sources):
    targets = destinations(root)
    # Preflight all three targets before mutating any file.
    for folder, target in targets.items():
        if target.exists():
            old = target.read_bytes()
            marker = f"<!-- Managed source: templates/context/host-roots/{folder}/README.md -->".encode()
            if marker not in old:
                fail(f"Refusing to overwrite an unmanaged host README: {target}")
    old_managed = retired_managed_readmes(root, fail_unmanaged=True)
    previous = {target: (target.read_bytes(), target.stat()) if target.exists() else None
                for target in targets.values()}
    modified = []
    retired = []
    try:
        return _apply_host_changes(root, sources, targets, old_managed,
                                   previous, modified, retired)
    except Exception:
        # Restore any completed replacements using source-independent preflight
        # bytes. A hard crash is recoverable from the per-file backups and
        # the next --check / --apply; a handled failure rolls back immediately.
        for old, archive, metadata in reversed(retired):
            old.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(archive, old)
            os.chown(old, metadata.st_uid, metadata.st_gid)
            os.chmod(old, stat.S_IMODE(metadata.st_mode))
        for target in reversed(modified):
            old = previous[target]
            if old is None:
                target.unlink(missing_ok=True)
                continue
            data, metadata = old
            fd, name = tempfile.mkstemp(dir=target.parent, prefix=".README.restore.")
            try:
                with os.fdopen(fd, "wb") as stream:
                    stream.write(data);stream.flush();os.fsync(stream.fileno())
                os.chown(name, metadata.st_uid, metadata.st_gid)
                os.chmod(name, stat.S_IMODE(metadata.st_mode))
                os.replace(name, target)
            finally:
                if os.path.exists(name):os.unlink(name)
        raise


def _apply_host_changes(root, sources, targets, old_managed, previous, modified, retired):
    for folder, target in targets.items():
        expected = sources[folder]
        if target.exists() and target.read_bytes() == expected:
            print(f"UNCHANGED: {target}")
            continue
        previous = target.stat() if target.exists() else None
        fd, name = tempfile.mkstemp(dir=target.parent, prefix=".README.")
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(expected)
                stream.flush()
                os.fsync(stream.fileno())
            if previous:
                staging = os.stat(name)
                if (staging.st_uid, staging.st_gid) != (previous.st_uid, previous.st_gid):
                    os.chown(name, previous.st_uid, previous.st_gid)
                os.chmod(name, stat.S_IMODE(previous.st_mode))
                backup = target.with_name(f"README.md.backup-{time.time_ns()}")
                shutil.copy2(target, backup)
            else:
                os.chmod(name, 0o644)
            os.replace(name, target)
            modified.append(target)
            print(f"INSTALLED: {target}")
            if previous:
                print(f"BACKUP: {backup}")
        finally:
            if os.path.exists(name):
                os.unlink(name)
    # Retire only marker-verified copies from old top-level directories,
    # retaining an owner-only backup in /opt/backup before unlinking.
    archive = root / "backup" / "host-readmes-retired"
    if old_managed:
        if archive.is_symlink() or (archive.exists() and not archive.is_dir()):
            fail(f"Unsafe legacy archive path: {archive}")
        archive.mkdir(mode=0o700, parents=True, exist_ok=True)
        for folder, old in old_managed.items():
            name = archive / f"{folder}.README.{time.time_ns()}.md"
            metadata = old.stat()
            shutil.copy2(old, name)
            os.chmod(name, 0o600)
            old.unlink()
            retired.append((old, name, metadata))
            print(f"RETIRED: {old} (backup: {name})")
        for old in old_managed.values():
            try:old.parent.rmdir()
            except OSError:pass
    return 0


def install_host(root, sources):
    # Serialize all 14 file replacements on the actual Ubuntu host. This
    # prevents overlapping apply operations from mixing different revisions.
    destinations(root)
    lock = root / "config" / ".managed-host-readmes.lock"
    if lock.is_symlink():fail(f"Unsafe host README lock: {lock}")
    fd = os.open(lock, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "rb+") as stream:
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(stream.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(stream, fcntl.LOCK_EX)
        return _install_host_locked(root, sources)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--validate", action="store_true", help="Validate Git sources only")
    mode.add_argument("--check", action="store_true", help="Compare host READMEs without changes")
    mode.add_argument("--apply", action="store_true", help="Install reviewed Git READMEs on /opt")
    args = parser.parse_args()
    sources = reviewed_sources()
    if args.validate:
        print(f"Validated {len(sources)} reviewed host-root README sources and context IDs")
        return 0
    if args.check:
        return check_host(DEFAULT_HOST_ROOT, sources)
    return install_host(DEFAULT_HOST_ROOT, sources)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, yaml.YAMLError, json.JSONDecodeError) as exc:
        print(f"host root README reconciliation failed: {exc}", file=sys.stderr)
        sys.exit(2)
