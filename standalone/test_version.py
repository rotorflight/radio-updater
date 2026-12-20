"""The desktop app shows the label the build wrote next to the catalogue."""
import io
import json
from pathlib import Path
import os
import tempfile
import unittest
from unittest.mock import patch

from app import version_label
import core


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


class Token(unittest.TestCase):
    def requests(self, url, token):
        seen = []

        class Response(io.BytesIO):
            def geturl(self):
                return url

        def opener(request, timeout):
            seen.append(request)
            return Response(b"[]")

        environment = {"GITHUB_TOKEN": token} if token else {}
        with patch.dict(os.environ, environment, clear=False), patch.object(core, "urlopen", opener):
            if not token:
                os.environ.pop("GITHUB_TOKEN", None)
            core.fetch(url, 100)
        return seen[0]

    def test_the_token_goes_only_to_the_api_and_never_onto_a_redirect(self):
        request = self.requests("https://api.github.com/repos/x/y/releases", "secret")
        self.assertEqual(request.unredirected_hdrs.get("Authorization"), "Bearer secret")
        self.assertNotIn("Authorization", request.headers)

    def test_no_token_for_other_hosts_or_without_one(self):
        self.assertNotIn("Authorization", self.requests("https://github.com/x/y/releases/download/a.zip", "secret").unredirected_hdrs)
        self.assertNotIn("Authorization", self.requests("https://api.github.com/repos/x/y/releases", "").unredirected_hdrs)


if __name__ == "__main__":
    unittest.main(verbosity=2)
