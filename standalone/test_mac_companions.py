"""Whole installations on a FAT card as macOS keeps it, with a companion file "._name" beside every
file and folder (see mac_card.py): on a simulated one everywhere, on a real FAT image on macOS."""
import errno
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import core
from core import STAGING, CardStore, Catalogue, Installer, local_release, recognise
import mac_disk
from mac_card import companion, mac_card
from self_test import CATALOGUE, SUITE, archive

PILOT = {
    "RADIO/radio.yml": "board: TX16S\nsemver: 2.12.6",
    "MODELS/model.yml": "pilot model",
    "SCRIPTS/TOOLS/other.lua": "other tool",
    "SCRIPTS/RFSUITE/user/preferences.ini": "pilot settings",
    "SOUNDS/rf/custom.wav": "custom sound",
}
PACKAGE = {path: content for path, content in SUITE.items() if "/user/" not in path}
OLD = dict(PACKAGE, **{
    "SCRIPTS/RFSUITE/core/lib/obsolete.lua": "old code",
    "SCRIPTS/RFSUITE/core/dropped/deep/old.lua": "in a folder the new package no longer has",
    "WIDGETS/rfsuite/main.lua": "old widget",
})
NEW = dict(PACKAGE, **{"SCRIPTS/RFSUITE/core/lib/feature.lua": "newer code", "WIDGETS/rfsuite/main.lua": "new widget"})


ZIPS = {id(files): archive(files) for files in (OLD, NEW)}  # one ZIP each: a second one would have another SHA-256


class Cut(OSError):
    """The card is gone in the middle of the work."""


class Card:
    """What the tests need of a card: files put on it as macOS would, and whole actions."""
    kernel = False

    def make_card(self, files=PILOT):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        with self.on_mac():
            self.put(files)
        return self.root

    def on_mac(self, **options):
        return mac_card(self.root, kernel=self.kernel, **options)

    def put(self, files):
        for path, content in files.items():
            folder = self.root
            for part in path.split("/")[:-1]:
                folder = folder / part
                if not folder.is_dir():
                    folder.mkdir()
            handle = os.open(self.root / path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC | getattr(os, "O_BINARY", 0), 0o600)
            os.write(handle, content.encode())
            os.close(handle)

    def installer(self):
        return Installer(POLICIES, CardStore(self.root))

    def install(self, files):
        data = ZIPS[id(files)]
        installer = self.installer()
        installer.install(local_release("edgetx-suite", "local.zip", data), data)
        return installer.counts

    def finish(self, files):
        """What a pilot does after an interruption: Resume, or the installation again if none is open."""
        if self.installer().pending():
            self.installer().resume(ZIPS[id(files)])
        else:
            self.install(files)

    def assert_installed(self, files, gone=()):
        for path, content in files.items():
            self.assertEqual((self.root / path).read_bytes(), content.encode(), path)
        for path in gone:
            self.assertFalse((self.root / path).exists(), path)
        for path, content in PILOT.items():
            self.assertEqual((self.root / path).read_bytes(), content.encode(), path)
            self.assertTrue(companion(self.root / path).is_file(), f"the companion of the pilot's {path} stays")
        self.assertIsNone(self.installer().pending())
        self.assertFalse((self.root / "RFUPDATE").exists())
        self.assertFalse(companion(self.root / "RFUPDATE").exists())


class Ways(Card):
    """The same tests for the simulated card and the real one."""
    def test_the_system_looks_after_the_companions(self):
        """The rules mac_card.py follows. Without a companion at the start the other tests prove nothing."""
        root = self.make_card({"a/file": "1", "a/other": "2", "b/file": "3"})
        with self.on_mac():
            self.assertTrue(companion(root / "a/file").is_file(), "a file has a companion")
            self.assertTrue(companion(root / "a").is_file(), "a folder has one")
            self.assertIn("._file", [item.name for item in (root / "a").iterdir()], "it is listed")
            os.replace(root / "a/file", root / "b/moved")
            self.assertFalse(companion(root / "a/file").exists(), "it leaves with its file")
            self.assertTrue(companion(root / "b/moved").is_file(), "and arrives with it")
            (root / "b/moved").unlink()
            self.assertFalse(companion(root / "b/moved").exists(), "it is removed with its file")
            companion(root / "b/file").unlink()
            self.assertTrue((root / "b/file").is_file(), "a file stays when its companion is removed")
            os.replace(root / "b/file", root / "a/other")
            self.assertFalse(companion(root / "a/other").exists(), "a file without one leaves none at its destination")
            (root / "a/other").unlink()
            os.close(os.open(root / "a/._alone", os.O_CREAT | os.O_WRONLY, 0o600))
            self.assertEqual([item.name for item in (root / "a").iterdir()], ["._alone"])
            (root / "a").rmdir()  # a folder in which only companions are left can be removed
            self.assertFalse(companion(root / "a").exists(), "it is removed with its folder")

    def test_a_first_installation(self):
        self.make_card()
        with self.on_mac():
            self.install(NEW)
        self.assert_installed(NEW)

    def test_an_update_and_the_same_version_again(self):
        self.make_card()
        with self.on_mac():
            self.install(OLD)
            self.assertTrue(companion(self.root / "SCRIPTS/RFSUITE/core/lib/obsolete.lua").is_file())
            self.assertEqual(self.install(NEW)["removed"], 2, "companions are not counted")
            self.assert_installed(NEW, gone=("SCRIPTS/RFSUITE/core/lib/obsolete.lua", "SCRIPTS/RFSUITE/core/lib/._obsolete.lua",
                                             "SCRIPTS/RFSUITE/core/dropped", "SCRIPTS/RFSUITE/core/._dropped"))
            self.install(NEW)
            self.assert_installed(NEW)
            self.assertEqual(recognise(CardStore(self.root))["packages"]["edgetx-suite"], ("1.0.0", "en"))

    def test_a_staged_package_is_discarded(self):
        self.make_card()
        with self.on_mac():
            self.install(OLD)
            installer = self.installer()
            with patch.object(installer, "apply", side_effect=Cut), self.assertRaises(Cut):
                data = ZIPS[id(NEW)]
                installer.install(local_release("edgetx-suite", "local.zip", data), data)
            self.assertEqual(self.installer().pending()["phase"], "ready")
            self.installer().cancel()
        self.assert_installed(OLD)


class SimulatedCard(Ways, unittest.TestCase):
    def cut_at(self, change, **options):
        """Runs the update until the given change of the card; from there on every change fails."""
        count = [0]

        def before():
            count[0] += 1
            if count[0] >= change:
                raise Cut(errno.EIO, "The card is gone")
        with self.on_mac(before=before, **options):
            try:
                self.install(NEW)
            except Cut:
                return True
        return False

    def test_every_interruption_is_finished(self):
        """Cut before each single change of the card, then finished: on the same Mac and on another
        computer, where the companions are files that nothing looks after. The update is also cut at every
        fifth change with the companions first in a listing; the web page's tests do that at each change."""
        cards = {"first installation": self.make_card(), "update": self.make_card()}
        with self.on_mac():
            self.install(OLD)
        gone = ("SCRIPTS/RFSUITE/core/lib/obsolete.lua", "SCRIPTS/RFSUITE/core/dropped")
        changes = {}
        self.enterContext(patch.object(os, "fsync"))  # nothing here depends on it, and it is slow
        for start, card in cards.items():
            for later in ("companions behind", "another computer") + (("companions first",) if start == "update" else ()):
                change, more = 1, True
                while more:
                    with self.subTest(start=start, later=later, change=change):
                        self.root = card.with_name(f"{card.name}-cut")
                        shutil.rmtree(self.root, ignore_errors=True)
                        shutil.copytree(card, self.root)
                        more = self.cut_at(change, companions_first=later == "companions first")
                        if later == "another computer":
                            self.finish(NEW)
                            self.assertEqual([path.name for path in self.root.iterdir() if path.name.lower() == "rfupdate"], [])
                            for path, content in {**NEW, **PILOT}.items():
                                self.assertEqual((self.root / path).read_bytes(), content.encode(), path)
                        else:
                            with self.on_mac(companions_first=later == "companions first"):
                                self.finish(NEW)
                            self.assert_installed(NEW, gone)
                    change += 5 if later == "companions first" else 1
                    if not more:
                        shutil.rmtree(self.root)
                changes[start, later] = change
        self.assertGreater(min(changes.values()), 25, changes)  # it was cut, and not only at its beginning

    def left_behind(self):
        """The state in which an earlier updater stopped: complete, only the journal and its companion left."""
        self.make_card()
        with self.on_mac():
            installer = self.installer()
            with patch.object(installer, "cleanup"):
                data = ZIPS[id(NEW)]
                installer.install(local_release("edgetx-suite", "local.zip", data), data)
            self.assertTrue((self.root / "RFUPDATE/._transaction.json").is_file())
        return self.root / "RFUPDATE"

    def test_a_card_an_earlier_updater_stopped_on_is_finished_by_resume(self):
        """Also after the pilot looked into the folder with the Finder, which leaves a .DS_Store there."""
        for left in ((), (".DS_Store",), (".DS_Store", "._.DS_Store")):
            with self.subTest(left=left):
                workspace = self.left_behind()
                for name in left:
                    (workspace / name).write_bytes(b"Finder")
                with self.on_mac():
                    self.installer().resume()
                self.assert_installed(NEW)

    def test_anything_else_in_the_workspace_is_still_refused(self):
        for name, folder in (("notes.txt", False), ("._notes.txt", False), ("._staging", True), (".DS_Store", True), ("._transaction.json.bak", False)):
            with self.subTest(name=name):
                workspace = self.left_behind()
                companion(workspace / "staging").unlink(missing_ok=True)
                (workspace / name).mkdir() if folder else (workspace / name).write_bytes(b"pilot")
                with self.on_mac(), self.assertRaisesRegex(ValueError, "Unexpected files remain"):
                    self.installer().resume()
                self.assertTrue((workspace / name).exists())
                self.assertEqual(self.installer().pending()["phase"], "complete")
                self.assertTrue((workspace / "._transaction.json").exists(), "nothing is removed before the refusal")

    def test_a_folder_without_a_journal_is_refused_unless_only_files_of_macos_are_left(self):
        self.make_card()
        workspace = self.root / "RFUPDATE"
        workspace.mkdir()
        (workspace / "._transaction.json").write_bytes(b"")
        (workspace / ".DS_Store").write_bytes(b"Finder")
        (workspace / "native-writes").mkdir()
        (workspace / "._native-writes").write_bytes(b"")
        self.assertIsNone(self.installer().pending())
        (workspace / "._notes.txt").write_bytes(b"")
        with self.assertRaisesRegex(ValueError, "Unrecognised RFUPDATE folder"):
            self.installer().pending()

    def test_only_what_is_gone_counts_as_removed(self):
        self.make_card()
        self.put({f"{STAGING}/a": "1", f"{STAGING}/b": "2"})
        store = CardStore(self.root)
        files, folders = store.walk_tree(STAGING)
        # A file in use, and a card that was pulled out, stay the errors they are.
        with patch.object(os, "unlink", side_effect=PermissionError(errno.EACCES, "in use")), self.assertRaises(PermissionError):
            store.clear_tree(STAGING, files, folders)
        with patch.object(os, "unlink", side_effect=FileNotFoundError(errno.ENOENT, "but it is there")), self.assertRaises(FileNotFoundError):
            store.clear_tree(STAGING, files, folders)
        away = self.root.with_name(self.root.name + "-pulled")
        self.root.rename(away)
        with self.assertRaises(FileNotFoundError):
            store.clear_tree(STAGING, files, folders)
        away.rename(self.root)
        # Another kind in its place is refused; a file that is gone is counted like the others.
        (self.root / STAGING / "a").unlink()
        (self.root / STAGING / "a").mkdir()
        with self.assertRaisesRegex(ValueError, "Unexpected entry"):
            store.clear_tree(STAGING, files, folders)
        (self.root / STAGING / "a").rmdir()
        ticks = []
        self.put({f"{STAGING}/b": "2"})
        store.clear_tree(STAGING, files, folders, lambda: ticks.append(1))
        self.assertEqual(len(ticks), 2)
        self.assertEqual(list((self.root / STAGING).iterdir()), [])


@unittest.skipUnless(sys.platform == "darwin", "needs macOS, which keeps the companions")
class RealFatImage(Ways, unittest.TestCase):
    """The same ways on a FAT volume of the system itself, so mac_card.py is held to what macOS does."""
    kernel = True

    def make_card(self, files=PILOT):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        image, mount = Path(directory.name) / "card.dmg", Path(directory.name) / "card"
        mount.mkdir()
        before = mac_disk.nodes()
        mac_disk.hdiutil("create", "-size", "64m", "-fs", "MS-DOS FAT32", "-volname", "CARD", str(image), before=before)
        mac_disk.hdiutil("attach", "-nobrowse", "-mountpoint", str(mount), str(image), before=before)
        self.addCleanup(mac_disk.hdiutil, "detach", "-force", str(mount), before=before)
        self.root = mount.resolve()
        with self.on_mac():
            self.put(files)
        return self.root


class DiskHolder(unittest.TestCase):
    """mac_disk.py with a stand-in for hdiutil: it adds nothing to a success and never replaces a failure."""
    def call(self, code, **stand_ins):
        said = []
        with patch.object(subprocess, "run", side_effect=[subprocess.CompletedProcess([], 0)] if code == 0 else subprocess.CalledProcessError(code, "hdiutil")) as run, \
                patch.multiple(mac_disk, **{"say": lambda *texts: said.extend(texts), **stand_ins}):
            try:
                mac_disk.hdiutil("detach", "-force", "card", before={"/dev/disk0"})
                end = 0
            except subprocess.CalledProcessError as error:
                end = error.returncode
        run.assert_called_once_with(["hdiutil", "detach", "-force", "card"], check=True)
        return end, "\n".join(said)

    def test_a_success_asks_nothing(self):
        with patch.object(subprocess, "Popen", side_effect=AssertionError("nothing is started")):
            self.assertEqual(self.call(0, nodes=lambda: self.fail("nothing is looked up")), (0, ""))

    def test_a_failure_names_the_holder_of_the_new_nodes_and_stays(self):
        asked = []

        def start(*command):
            asked.append(command)
            says = "storagekitd 260 root 3r /dev/rdisk2" if "/usr/sbin/lsof" in command else "another answer"
            return subprocess.Popen([sys.executable, "-c", f"print({says!r})"], stdout=subprocess.PIPE, text=True)
        end, said = self.call(16, start=start, nodes=lambda: {"/dev/disk0", "/dev/disk2", "/dev/rdisk2"})
        self.assertEqual(end, 16)
        self.assertIn("storagekitd 260 root 3r /dev/rdisk2", said)
        lsof = [command for command in asked if "/usr/sbin/lsof" in command]
        self.assertEqual([command[command.index("--") + 1:] for command in lsof], [("/dev/disk2", "/dev/rdisk2")], "not the disk of the system")

    def test_a_failure_stays_when_nobody_can_be_asked(self):
        for name, stand_ins in {
            "no such command": {"start": lambda *command: FileNotFoundError(command[0])},
            "no node left": {"nodes": lambda: {"/dev/disk0"}, "start": lambda *command: FileNotFoundError(command[0])},
            "a fault of its own": {"who_holds": lambda *_: 1 / 0},
            "nowhere to write": {"say": lambda *texts: 1 / 0},
        }.items():
            with self.subTest(name):
                self.assertEqual(self.call(1, **stand_ins)[0], 1)

    def test_a_long_answer_keeps_its_end(self):
        process = subprocess.Popen([sys.executable, "-c", "print(*range(9), sep='\\n')"], stdout=subprocess.PIPE, text=True)
        self.assertEqual(mac_disk.answer(process, 60, 2), "(7 lines before these)\n7\n8\n(exit 0)")

    def test_a_command_that_hangs_is_given_up(self):
        process = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], stdout=subprocess.PIPE, text=True)
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.wait)
        self.assertEqual(mac_disk.answer(process, 0.2), "(no answer within 0.2 s)")


POLICIES = Catalogue(CATALOGUE).policies

if __name__ == "__main__":
    unittest.main()
