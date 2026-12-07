"""ABR-116: depth slices do not modify reviewed provenance or dependency order."""
import unittest
from context_resolver import TIER_SECTIONS, apply_depth_slice, resolve_depth_for_doc


class DepthTests(unittest.TestCase):
    SOURCE = ("---\ncontext:\n  id: host.tools\n---\n\n# Header\n\n"
              + "".join("## " + title + "\nParagraph " + str(n) + "\n\n"
                        for n, title in enumerate(TIER_SECTIONS)))

    def test_depth_is_monotonic_and_full_is_unchanged(self):
        shallow = apply_depth_slice(self.SOURCE, 0)
        medium = apply_depth_slice(self.SOURCE, 1)
        self.assertLess(len(shallow), len(medium))
        self.assertLess(len(medium), len(self.SOURCE))
        self.assertIn("## Does not own", shallow)
        self.assertNotIn("## Structure and dependencies", shallow)
        self.assertIn("## Runtime contract", medium)
        self.assertNotIn("## Verification", medium)
        self.assertEqual(apply_depth_slice(self.SOURCE, 2), self.SOURCE)
        self.assertEqual(apply_depth_slice(self.SOURCE, None), self.SOURCE)

    def test_direct_vs_dependency_and_type_override(self):
        self.assertEqual(resolve_depth_for_doc("host.tools", ["topic: tools"],
                         depth=2, parent_depth=1, other_depth=0), 1)
        self.assertEqual(resolve_depth_for_doc("repo.memory", ["required by: repo.bridge"],
                         depth=2, parent_depth=1, other_depth=0), 0)
        self.assertEqual(resolve_depth_for_doc("host.tools", ["required by: repo.bridge"],
                         depth=2, parent_depth=1, other_depth=0,
                         depth_by_type={"host": 1}), 1)
        self.assertEqual(resolve_depth_for_doc("repo.memory", ["topic: memory"]), None)

    def test_invalid_depth_rejected(self):
        for invalid in (-1, 3, True, "1"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                apply_depth_slice(self.SOURCE, invalid)
        with self.assertRaises(ValueError):
            resolve_depth_for_doc("host.tools", ["topic: host"], depth_by_type={"host": 5})


if __name__ == "__main__":
    unittest.main()
