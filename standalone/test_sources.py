"""Open pull requests and recent commits offered for development builds, each pinned."""
import json
import unittest
from unittest.mock import patch

import development
from development import Branch, discover_commits, discover_pulls

SHA = lambda n: f"{n:040x}"


class Sources(unittest.TestCase):
    def test_pull_requests_are_pinned_and_forks_marked(self):
        repo = development.repository("edgetx-suite")
        rows = [{"number": 7, "title": "A fix\nwith a second line", "head": {"sha": SHA(7), "repo": {"full_name": "someone/fork"}}},
                {"number": 6, "title": "Inside", "head": {"sha": SHA(6), "repo": {"full_name": repo}}},
                {"number": 5, "title": "Gone", "head": {"sha": SHA(5), "repo": None}}]
        with patch.object(development, "fetch", lambda url, limit: json.dumps(rows).encode()):
            pulls = discover_pulls("edgetx-suite")
        self.assertEqual([p.commit for p in pulls], [SHA(7), SHA(6), SHA(5)])
        self.assertEqual([p.fork for p in pulls], [True, False, True])
        self.assertTrue(all(p.kind == "pull" for p in pulls))
        self.assertNotIn("\n", pulls[0].label)

    def test_recent_commits_of_the_default_branch(self):
        rows = [{"sha": SHA(i), "commit": {"message": f"change {i}\n\nbody", "committer": {"date": "2026-12-01T00:00:00Z"}}} for i in range(1, 21)]
        seen = []
        def fake(url, limit):
            seen.append(url)
            return json.dumps(rows).encode()
        with patch.object(development, "fetch", fake):
            commits = discover_commits("edgetx-suite", Branch("master", SHA(99), True))
        self.assertEqual(len(commits), 20)
        self.assertIn("sha=" + SHA(99), seen[0])
        self.assertEqual(commits[0].name, "master@" + SHA(1)[:7])

    def test_invalid_heads_are_refused(self):
        with self.assertRaises(ValueError):
            Branch("PR #1", "not-a-sha", kind="pull")
        with self.assertRaises(ValueError):
            Branch("x", SHA(1), kind="tag")


if __name__ == "__main__":
    unittest.main(verbosity=2)
