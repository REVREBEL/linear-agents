#!/usr/bin/env python3
"""Validate reviewed Agent Context v1 metadata without resolving or running agents."""
from pathlib import Path
import sys

from context_contract import validate_context_contract
from context_resolver import TIER_SECTIONS



def validate_locked_tiers(base):
    """The eleven new host v2 sources retain an exact six-section contract."""
    folders = ("bin", "tools", "services", "config", "state", "workspaces",
               "cache", "secrets", "docker", "backup", "scripts")
    for folder in folders:
        filename = base / "templates/context/host-roots" / folder / "README.md"
        text = filename.read_text(encoding="utf-8")
        sections = tuple(line[3:] for line in text.splitlines() if line.startswith("## "))
        if sections != TIER_SECTIONS:
            raise ValueError(f"Locked tier headings differ for {filename}: {sections!r}")

if __name__ == "__main__":
    try:
        result = validate_context_contract(Path(__file__).resolve().parents[1])
        validate_locked_tiers(Path(__file__).resolve().parents[1])
        print("Validated Agent Context v1 manifest, roots, aliases, frontmatter and "
              f"{len(result['validatedDocumentIds'])} source-backed README dependencies")
    except (ValueError, OSError) as error:
        print(f"Agent Context v1 validation failed: {error}", file=sys.stderr)
        sys.exit(2)
