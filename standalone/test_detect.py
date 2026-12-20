"""Card detection: recognised cards are offered, everything else is not."""
from pathlib import Path
import tempfile
import unittest

from detect import _linux_roots, find_cards, network_mounts
from self_test import EDGE_CARD, ETHOS_CARD, populate


class Detection(unittest.TestCase):
    def test_only_recognised_cards_are_offered(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            edge, ethos, other = base / "EDGE", base / "ETHOS", base / "USB"
            for path in (edge, ethos, other):
                path.mkdir()
            populate(edge, EDGE_CARD)
            populate(ethos, ETHOS_CARD)
            (other / "photo.jpg").write_bytes(b"x")
            found = find_cards([str(other), str(ethos), str(edge)])
            self.assertEqual([Path(p).name for p, _ in found], ["EDGE", "ETHOS"])
            self.assertEqual([info["system"] for _, info in found], ["EdgeTX", "Ethos"])

    def test_linux_walk_skips_network_shares_and_stops_at_two_levels(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory) / "media"
            (base / "pilot" / "CARD" / "deep").mkdir(parents=True)
            (base / "nas" / "share").mkdir(parents=True)
            mounts = f"server:/x {base / 'nas'} nfs4 rw 0 0\n"
            found = list(_linux_roots(bases=(str(base),), depth=2, mounts=mounts))
            self.assertIn(str(base / "pilot" / "CARD"), found)
            self.assertNotIn(str(base / "pilot" / "CARD" / "deep"), found)
            self.assertFalse(any("nas" in path for path in found))

    def test_mount_names_are_decoded(self):
        self.assertEqual(network_mounts("a /mnt/my\\040share cifs rw 0 0\nb /media/card vfat rw 0 0\n"), ["/mnt/my share"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
