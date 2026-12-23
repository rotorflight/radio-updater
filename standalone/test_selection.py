"""The desktop rows follow the same selection rule as the web page (test/selection-cases.json)."""
import json
from pathlib import Path
import unittest

from core import empty_hint, install_reason, preferred_release, standing, suite_version, ticked, version_label, visible_releases

CASES = json.loads((Path(__file__).resolve().parents[1] / "test" / "selection-cases.json").read_text(encoding="utf-8"))


class Selection(unittest.TestCase):
    def test_shared_cases(self):
        for case in CASES["cases"]:
            with self.subTest(case["name"]):
                visible = visible_releases(case["releases"], case["includeTest"])
                self.assertEqual([r["file"] for r in visible], case["visible"])
                chosen = preferred_release(visible, case["installed"], case.get("picked"), case.get("remembered"))
                self.assertEqual(chosen["file"] if chosen else None, case["preferred"])
                self.assertEqual(empty_hint(case["releases"], case["includeTest"]), case["hint"])
                state, *found = standing(visible, case["installed"])
                self.assertEqual(dict(zip(("state", "version", "elsewhere", "test"), [state] + [r and r["version"] for r in found])),
                                 case["standing"])

    def test_suite_versions(self):
        for case in CASES["suiteVersions"]:
            self.assertEqual(suite_version(case["text"]), case["version"], case)

    def test_labels(self):
        for label in CASES["labels"]:
            self.assertEqual(version_label(label), label["label"])

    def test_reasons(self):
        for case in CASES["reasons"]:
            self.assertEqual(install_reason(**{name: value for name, value in case.items() if name != "reason"}), case["reason"], case)

    def test_ticks(self):
        for case in CASES["ticks"]:
            self.assertEqual(ticked(case["installed"], case["state"], case["shown"], case["tick"]), (case["ticked"], case["kept"]), case)


if __name__ == "__main__":
    unittest.main(verbosity=2)
