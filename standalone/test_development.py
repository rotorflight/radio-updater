"""Regression tests for the pinned, source-derived development channel."""
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from core import CardStore, Catalogue, Installer, LocalZipError, detect_packages, policy_for_release, prepare, recognise, sha
from development import (Branch, SourceTree, build_archive, discover_branches,
                         discover_languages, download_and_build, examine_local_zip)
from self_test import CATALOGUE, EDGE_CARD, ETHOS_CARD, FaultStore, populate

SHA = "1234567890abcdef1234567890abcdef12345678"
BRANCH = Branch("feature/test-branch", SHA)
LUA = {
    "src/SCRIPTS/TOOLS/rf2.lua": "return 1",
    "src/SCRIPTS/RF2/rf2.lua": 'luaVersion = "2.3.0.1"',
    "src/SCRIPTS/RF2/settings.lua": "new default",
}
RF1 = {
    "src/SCRIPTS/TOOLS/rf.lua": "return 1",
    "src/SCRIPTS/RF/ui.lua": "return 2",
    "src/SOUNDS/en/d.wav": b"legacy sound",
}
ETHOS = {
    "src/rfsuite/main.lua": 'local version = {major = 2, minor = 3, revision = 1, suffix = ""}',
    "src/rfsuite/lib/build_info.lua": 'build_info.version = {major = 2, minor = 3, revision = 1, suffix = ""}',
    "src/rfsuite/i18n/en.json": json.dumps({"foo": {"english": "Hello"}}),
    "src/rfsuite/lib/code.lua": 'return "@i18n(foo)@", "@i18n(missing)@"',
    "src/rfsuite/audio/en/beep.wav": b"tone",
}
EDGE = {
    "src/main.lua": "return 'SCRIPTS/RFSUITE/core'",
    "src/rfsuite/lib/paths.lua": 'return { core = "/SCRIPTS/RFSUITE/core" }',
    "src/rfsuite/lib/version.lua": "M.MAJOR = 1\nM.MINOR = 0\nM.PATCH = 0",
    "src/rfsuite/lib/system_locale.lua": 'local BAKED = "@i18n_language@"',
    "src/rfsuite/i18n/init.lua": "return {}",
    "src/rfsuite/i18n/en.lua": 'return {\n  foo = "Hello",\n}\n',
    "src/rfsuite/lib/code.lua": 'return "@i18n(foo)@"',
    "src/rfsuite/audio/en/default/evt/test.wav": b"audio",
}


def source_archive(package, files, commit=SHA):
    prefix = {"lua-scripts": "rotorflight-lua-scripts", "edgetx-suite": "rotorflight-lua-edgetx-suite",
              "ethos-suite": "rotorflight-lua-ethos-suite"}[package] + "-" + commit + "/"
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, value in files.items():
            archive.writestr(prefix + name, value)
    return output.getvalue()


class DevelopmentTests(unittest.TestCase):
    def setUp(self):
        self.policies = Catalogue(CATALOGUE).policies

    def test_branch_default_and_pinned_locales(self):
        def response(url, _limit):
            if "/git/trees/" in url:
                self.assertIn(SHA, url)
                return json.dumps({"tree": [{"path": p, "type": "blob"} for p in EDGE], "truncated": False}).encode()
            if "/branches?" in url:
                return json.dumps([{"name": BRANCH.name, "commit": {"sha": SHA}},
                                   {"name": "master", "commit": {"sha": "a" * 40}}]).encode()
            return b'{"default_branch":"master"}'
        with patch("development.fetch", side_effect=response):
            branches = discover_branches("edgetx-suite")
            self.assertTrue(branches[0].default)
            self.assertEqual(branches[1], BRANCH)
            self.assertEqual(discover_languages("edgetx-suite", BRANCH), ["en"])

    def test_the_branch_of_rotorflight_1_is_not_offered(self):
        names = ["RF-1.0.x", "RF-2.2.x", "master"]
        rows = json.dumps([{"name": name, "commit": {"sha": SHA}} for name in names]).encode()
        with patch("development.fetch", side_effect=lambda url, _limit: rows if "/branches?" in url else b'{"default_branch":"master"}'):
            self.assertEqual([branch.name for branch in discover_branches("lua-scripts")], ["master", "RF-2.2.x"])
            self.assertEqual([branch.name for branch in discover_branches("edgetx-suite")], ["master", "RF-1.0.x", "RF-2.2.x"])

    def test_an_unfinished_installation_of_rotorflight_1_can_still_be_finished_or_discarded(self):
        """One begun by an earlier updater: the card stays usable, and the same commit gives the same ZIP. A
        first installation goes straight to its place and can only be finished; over an older one it is prepared
        first and can also be discarded."""
        source = source_archive("lua-scripts", RF1)
        release, data = build_archive(self.policies, "lua-scripts", BRANCH, "all", source)
        older = {"SCRIPTS/TOOLS/rf.lua": "older", "SCRIPTS/RF/ui.lua": "older"}
        for before, phase, finish in (({}, "applying", True), (older, "staging", True), (older, "staging", False)):
            with self.subTest(phase, finish=finish), tempfile.TemporaryDirectory() as directory:
                populate(Path(directory), {**EDGE_CARD, **before})
                store = FaultStore(Path(directory))
                store.fault = lambda path: path.endswith("ui.lua")
                with self.assertRaises(OSError):
                    Installer(self.policies, store).install(release, data)
                store.fault = None
                self.assertEqual(recognise(store)["system"], "EdgeTX")
                installer = Installer(self.policies, store)
                self.assertEqual((installer.pending()["release"]["sourceBuild"]["layout"], installer.pending()["phase"]), ("rf1", phase))
                if finish:
                    installer.resume(build_archive(self.policies, "lua-scripts", BRANCH, "all", source)[1])
                    self.assertEqual(store.read("SCRIPTS/RF/ui.lua"), b"return 2")
                else:
                    installer.cancel()
                    self.assertEqual(store.read("SCRIPTS/RF/ui.lua"), b"older")
                self.assertIsNone(installer.pending())

    def test_exact_commit_archive_and_traversal(self):
        with zipfile.ZipFile(io.BytesIO(source_archive("lua-scripts", LUA, "a" * 40))) as archive:
            with self.assertRaisesRegex(ValueError, "selected commit"):
                SourceTree(archive, "lua-scripts", SHA)
        malicious = dict(LUA, **{"src/SCRIPTS/RF2/../../MODELS/pilot.yml": "bad"})
        with self.assertRaises(ValueError):
            build_archive(self.policies, "lua-scripts", BRANCH, "all", source_archive("lua-scripts", malicious))

    def test_source_download_uses_sha_only(self):
        class Response(io.BytesIO):
            def geturl(self):
                return "https://codeload.github.com/rotorflight/rotorflight-lua-scripts/zip/" + SHA
        data = source_archive("lua-scripts", LUA)
        with patch("development.urlopen", return_value=Response(data)) as get:
            release, generated = download_and_build(self.policies, "lua-scripts", BRANCH, "all")
        self.assertIn("/zip/" + SHA, get.call_args.args[0].full_url)
        self.assertNotIn(BRANCH.name, get.call_args.args[0].full_url)
        self.assertEqual(release["sourceBuild"]["commit"], SHA)
        self.assertGreater(len(generated), 0)

    def test_repeatable_build_local_zip_and_resume(self):
        source = source_archive("lua-scripts", LUA)
        release, data = build_archive(self.policies, "lua-scripts", BRANCH, "all", source)
        rebuilt, repeated = build_archive(self.policies, "lua-scripts", BRANCH, "all", source)
        self.assertEqual((release, data), (rebuilt, repeated))
        self.assertEqual(examine_local_zip(self.policies, "EdgeTX", release["asset"], data, sha(data)), (release, "checksum"))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            populate(root, EDGE_CARD)
            store = FaultStore(root)
            installer = Installer(self.policies, store)
            store.fault = lambda path: path.startswith("RFUPDATE/staging/") and path.endswith("rf2.lua")
            with self.assertRaises(OSError):
                installer.install(release, data)
            self.assertEqual(installer.pending()["release"]["sourceBuild"]["commit"], SHA)
            store.fault = None
            installer.resume(repeated)
            self.assertIn(SHA[:12], recognise(store)["packages"]["lua-scripts"][0])
            self.assertEqual(store.read("SCRIPTS/RF2/settings.lua"), b"rf2 settings")
            self.assertIsNone(installer.pending())

    def test_a_suite_build_carries_the_fourth_number_and_the_candidate(self):
        for more, base in (("", "1.0.0"), ("\nM.SUITE_PATCH = 0\nM.RC = 0", "1.0.0"), ("\nM.SUITE_PATCH = 1\nM.RC = 0", "1.0.0.1"),
                           ("\nM.SUITE_PATCH = 0\nM.RC = 2", "1.0.0-RC2")):
            with self.subTest(base, more=more):
                source = source_archive("edgetx-suite", {**EDGE, "src/rfsuite/lib/version.lua": EDGE["src/rfsuite/lib/version.lua"] + more})
                release, _ = build_archive(self.policies, "edgetx-suite", BRANCH, "en", source)
                self.assertEqual(release["version"], f"{base}-feature-test-branch-{SHA[:12]}")

    def test_rf1_policy_preserves_rf2_and_other_audio(self):
        release, data = build_archive(self.policies, "lua-scripts", BRANCH, "all", source_archive("lua-scripts", RF1))
        self.assertEqual(release["sourceBuild"]["layout"], "rf1")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            populate(root, dict(EDGE_CARD, **{"SCRIPTS/RF2/rf2.lua": "old RF2", "SOUNDS/en/custom.wav": "pilot"}))
            store = CardStore(root)
            Installer(self.policies, store).install(release, data)
            self.assertEqual(store.read("SCRIPTS/RF2/rf2.lua"), b"old RF2")
            self.assertEqual(store.read("SOUNDS/en/custom.wav"), b"pilot")
            self.assertEqual(store.read("SCRIPTS/RF/ui.lua"), b"return 2")
        # Exported as a local ZIP, its package is recognised by its provenance: the RF 1.x layout has
        # none of the files the current Lua Scripts policy requires.
        self.assertEqual(detect_packages(self.policies, [i.filename for i in zipfile.ZipFile(io.BytesIO(data)).infolist()]), [])
        unchecked, check = examine_local_zip(self.policies, "EdgeTX", release["asset"], data, "")
        self.assertEqual((unchecked, check), (dict(release, unverified=True), "unverified"))
        malicious = dict(RF1, **{"src/SOUNDS/en/custom.wav": "unexpected"})
        with self.assertRaisesRegex(ValueError, "permitted package layout"):
            build_archive(self.policies, "lua-scripts", BRANCH, "all", source_archive("lua-scripts", malicious))

    def test_local_zip_entered_sha256_must_match(self):
        release, data = build_archive(self.policies, "lua-scripts", BRANCH, "all", source_archive("lua-scripts", LUA))
        for expected, key in (("0" * 64, "error.hashMismatch"), ("not a hash", "error.hashFormat"), ("a" * 63, "error.hashFormat")):
            with self.subTest(expected=expected), self.assertRaises(LocalZipError) as refused:
                examine_local_zip(self.policies, "EdgeTX", release["asset"], data, expected)
            self.assertEqual(refused.exception.key, key)
        self.assertEqual(examine_local_zip(self.policies, "EdgeTX", release["asset"], data,
                                           sha(data).upper()), (release, "checksum"))
        # Without a SHA-256 the exported build keeps its provenance and is marked unverified.
        unchecked, check = examine_local_zip(self.policies, "EdgeTX", release["asset"], data, "  ")
        self.assertEqual(check, "unverified")
        self.assertEqual(unchecked, dict(release, unverified=True))

    def test_ethos_warning_and_runtime_version(self):
        release, data = build_archive(self.policies, "ethos-suite", BRANCH, "en", source_archive("ethos-suite", ETHOS))
        warning = release["sourceBuild"]["translationWarnings"]
        self.assertEqual(warning, {"keys": 1, "occurrences": 1, "examples": ["missing"]})
        records, contents, _ = prepare(policy_for_release(self.policies, release), release, data)
        self.assertGreater(len(records), 0)
        self.assertIn(b'Hello', contents["scripts/rfsuite/lib/code.lua"])
        self.assertIn(b'@i18n(missing)@', contents["scripts/rfsuite/lib/code.lua"])
        self.assertIn(SHA[:12].encode(), contents["scripts/rfsuite/lib/build_info.lua"])

    def test_edge_translation_and_build_identity(self):
        release, data = build_archive(self.policies, "edgetx-suite", BRANCH, "en", source_archive("edgetx-suite", EDGE))
        _, contents, _ = prepare(policy_for_release(self.policies, release), release, data)
        self.assertEqual(contents["SCRIPTS/RFSUITE/core/lib/code.lua"], b'return "Hello"')
        self.assertEqual(contents["SCRIPTS/RFSUITE/core/lib/system_locale.lua"], b'local BAKED = "en"')
        self.assertIn(SHA[:12].encode(), contents["SCRIPTS/RFSUITE/core/build.txt"])
        self.assertIn("SOUNDS/rf/en/evt/test.wav", contents)


if __name__ == "__main__":
    unittest.main(verbosity=2)
