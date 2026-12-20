"""The notice about a newer updater."""
import unittest

from update_check import check, newer_release

R = lambda tag, draft=False: {"tag_name": tag, "draft": draft, "html_url": "https://example.invalid/" + tag}


class UpdateNotice(unittest.TestCase):
    def test_release_build_sees_newer_finals_only(self):
        releases = [R("snapshot/0.3.0"), R("release/0.2.0"), R("release/0.1.0")]
        self.assertEqual(newer_release("0.1.0", releases)["version"], "0.2.0")
        self.assertIsNone(newer_release("0.2.0", releases))

    def test_snapshot_build_also_sees_newer_snapshots(self):
        releases = [R("snapshot/0.3.0"), R("release/0.2.0")]
        self.assertEqual(newer_release("0.2.0-snapshot", releases)["version"], "0.3.0-snapshot")
        self.assertEqual(newer_release("0.3.0-snapshot", [R("release/0.3.0")])["version"], "0.3.0")

    def test_development_builds_and_drafts_do_not_ask(self):
        self.assertIsNone(newer_release("0.1.0+abc1234", [R("release/9.9.9")]))
        self.assertIsNone(newer_release("0.1.0", [R("release/9.9.9", draft=True)]))
        self.assertIsNone(check("0.1.0+abc1234", lambda *_: self.fail("no request for a development build")))

    def test_failures_are_silent(self):
        def broken(*_):
            raise OSError("offline")
        self.assertIsNone(check("0.1.0", broken))
        self.assertIsNone(check("0.1.0", lambda *_: b"not json"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
