"""The desktop app shows the label the build wrote next to the catalogue."""
import json
from pathlib import Path
import tempfile
import unittest

from app import version_label


class VersionLabel(unittest.TestCase):
    def test_reads_the_built_label(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "version.json"
            path.write_text(json.dumps({"version": "0.1.0", "commit": "3f9a1c2", "label": "0.1.0+3f9a1c2"}), encoding="utf-8")
            self.assertEqual(version_label(path), "0.1.0+3f9a1c2")

    def test_says_so_when_the_build_wrote_none(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertIn("version unknown", version_label(Path(directory) / "version.json"))

    def test_the_build_output_matches_package_json(self):
        root = Path(__file__).resolve().parents[1]
        version = json.loads((root / "package.json").read_text(encoding="utf-8"))["version"]
        self.assertTrue(version_label(root / "dist" / "version.json").startswith(version))


if __name__ == "__main__":
    unittest.main(verbosity=2)
