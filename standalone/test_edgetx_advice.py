"""The advice on the EdgeTX the radio runs (issue #14), the same as the web page's: below EdgeTX 2.11
a warning that RFSuite for EdgeTX does not run there, below 2.12.6 a quiet hint, else nothing; the
warning is repeated in the confirmation before RFSuite for EdgeTX is installed."""
import gc
from pathlib import Path
import tempfile
import time
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
from core import EDGETX_ADVICE, CardStore, Catalogue, edgetx_level, recognise, small_display
from self_test import EDGE_CARD, LUA, SUITE, archive, populate

FIXTURES = [("2.10.5", "unsupported"), ("2.11.0", "older"), ("2.12.5", "older"), ("2.12.6", None), ("3.0.0", None),
            ("2.12.6-nightly", None), ("2.10.5+custom", None), ("custom", None)]


def radio_yml(root, semver, board="gx15"):
    (Path(root) / "RADIO" / "radio.yml").write_text(f"board: {board}\nsemver: {semver}\n", encoding="utf-8")


class Levels(unittest.TestCase):
    def test_each_level_from_radio_yml(self):
        for semver, level in FIXTURES:
            with self.subTest(semver=semver), tempfile.TemporaryDirectory() as card:
                populate(Path(card), EDGE_CARD)
                radio_yml(card, semver)
                info = recognise(CardStore(card))
                self.assertEqual(info["firmware"], semver)
                self.assertEqual(edgetx_level(info["firmware"]), level)
        self.assertIsNone(edgetx_level(None))
        self.assertIsNone(edgetx_level("2.12"), "only a full release version is compared")
        self.assertIsNone(edgetx_level("２.１２.５"), "only ASCII digits, as in the web page")

    def test_a_display_the_suite_is_not_made_for_is_known_by_the_board(self):
        for board, size in (("gx10", "320x240"), ("GX10", "320x240"), ("nv14", "320x480"), ("pocket", "128x64"), ("x9d+2019", "212x64"),
                            ("tx15", None), ("gx15", None), ("TX16S", None), ("tx16smk3", None), ("a-new-radio", None)):
            with self.subTest(board=board), tempfile.TemporaryDirectory() as card:
                populate(Path(card), EDGE_CARD)
                radio_yml(card, "2.12.6", board)
                self.assertEqual(small_display(recognise(CardStore(card))["board"]), size)
        self.assertIsNone(small_display(None))

    def test_the_numbers(self):
        self.assertEqual(EDGETX_ADVICE, {"packageId": "edgetx-suite", "floor": "2.11.0", "recommended": "2.12.6"})


class AdviceWindow(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        self.settings = tempfile.TemporaryDirectory()
        self.card = tempfile.TemporaryDirectory()
        self.files = tempfile.TemporaryDirectory()
        populate(Path(self.card.name), EDGE_CARD)
        catalogue = Catalogue(catalogue_path())
        self.questions = []
        self.patches = [
            patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json"),
            patch.object(catalogue, "refresh", lambda: catalogue.releases),
            patch("theme_panel.load_index", side_effect=OSError("offline")),
            patch("app.detect.find_cards", return_value=[]),
            patch("app.detect.usb_hint", return_value=None),
            patch("app.update_check.check", return_value=None),
            patch("tkinter.messagebox.askyesno", side_effect=lambda title, message, **kwargs: self.questions.append(message) and False),
        ]
        for item in self.patches:
            item.start()
        i18n.load("en")
        self.app = App(self.root, catalogue)
        self.app.store = CardStore(self.card.name)
        started = time.monotonic()  # the window's start-up steps run first, as in the other window tests
        self.settle(lambda: time.monotonic() - started > 0.6)

    def tearDown(self):
        if hasattr(self, "root"):
            self.root.destroy()
            del self.app, self.root
            gc.collect()
            for item in reversed(self.patches):
                item.stop()
            i18n.load("en")
            for folder in (self.card, self.settings, self.files):
                folder.cleanup()

    def card_runs(self, semver, board="gx15"):
        radio_yml(self.card.name, semver, board)
        self.app.info = recognise(self.app.store)
        self.app.render()

    def settle(self, until, seconds=30):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            self.root.update()
            if not self.app.busy and until():
                return
            time.sleep(0.02)
        self.fail("the window did not settle: " + self.app.status.get())

    def install_local(self, files):
        path = Path(self.files.name) / "chosen.zip"
        path.write_bytes(archive(files))
        self.questions.clear()
        with patch("tkinter.filedialog.askopenfilename", return_value=str(path)), \
             patch("tkinter.simpledialog.askstring", return_value=""):
            self.app.install_local()
            self.settle(lambda: bool(self.questions))
        return self.questions[0]

    def unsupported(self, found):
        return i18n.t("card.edgetxUnsupported", found=found, floor="2.11.0")

    def test_card_summary_per_level(self):
        for semver, level in FIXTURES:
            with self.subTest(semver=semver):
                self.card_runs(semver)
                shown = self.app.card_advice_label.winfo_manager() == "pack"
                if level == "unsupported":
                    self.assertTrue(shown)
                    self.assertEqual(self.app.card_advice.get(), self.unsupported(semver))
                    self.assertEqual(str(self.app.card_advice_label.cget("style")), "Warning.TLabel")
                elif level == "older":
                    self.assertTrue(shown)
                    self.assertEqual(self.app.card_advice.get(), f"EdgeTX {semver} found. EdgeTX 2.12.6 is recommended.")
                    self.assertEqual(str(self.app.card_advice_label.cget("style")), "Muted.TLabel")
                else:
                    self.assertFalse(shown)
                    self.assertEqual(self.app.card_advice.get(), "")

    def test_a_display_the_suite_is_not_made_for(self):
        """The card summary warns and names the Lua Scripts instead, whatever the EdgeTX; so does the confirmation."""
        for board, semver, size in (("gx10", "2.12.6", "320x240"), ("pocket", "2.10.5", "128x64")):
            with self.subTest(board):
                self.card_runs(semver, board)
                notice = i18n.t("card.smallDisplay", radio=board, size=size)
                self.assertEqual((self.app.card_advice.get(), str(self.app.card_advice_label.cget("style"))), (notice, "Warning.TLabel"))
                self.assertEqual(self.app.card_advice_label.winfo_manager(), "pack")
                self.assertTrue(self.install_local(SUITE).endswith("\n\n" + notice))
                self.assertNotIn(size, self.install_local(LUA))

    def test_without_the_suite_on_the_card_or_ticked_nothing_is_said_about_the_display(self):
        shown = lambda: (self.app.card_advice.get(), str(self.app.card_advice_label.cget("style")), self.app.card_advice_label.winfo_manager())
        self.app.include_test.set(True)
        for board, semver, size, quiet in (("gx10", "2.12.6", "320x240", ""), ("pocket", "2.10.5", "128x64", i18n.t("card.edgetxOlder", found="2.10.5", recommended="2.12.6"))):
            with self.subTest(board):
                radio_yml(self.card.name, semver, board)
                self.app.info = recognise(self.app.store)
                del self.app.info["packages"]["edgetx-suite"]
                row = next(row for row in self.app.rows if row.policy["id"] == "edgetx-suite")
                row.forget()
                self.app.render()
                before = (quiet, "Muted.TLabel", "pack" if quiet else "")
                self.assertEqual(shown(), before)
                row.check.invoke()
                self.assertTrue(row.checked.get())
                self.assertEqual(shown(), (i18n.t("card.smallDisplay", radio=board, size=size), "Warning.TLabel", "pack"), "the notice comes with the tick")
                row.check.invoke()
                self.assertEqual(shown(), before, "and goes with it")
                # One of several packages is on the card now: its tick goes, the card is read again at the end.
                row.check.invoke()
                self.app.events.put(("installed", "edgetx-suite"))
                self.settle(lambda: not row.checked.get())
                self.assertEqual(shown()[1:], ("Warning.TLabel", "pack"), "the notice stays while the next package is installed")
                self.assertIn(size, shown()[0])
                self.assertIn(size, self.install_local(SUITE), "before an installation it always stands")

    def test_the_german_strings(self):
        english = i18n.t("card.edgetxOlder", found="2.12.5", recommended="2.12.6")
        i18n.load("de")
        self.card_runs("2.12.5")
        german = i18n.t("card.edgetxOlder", found="2.12.5", recommended="2.12.6")
        self.assertNotEqual(german, english)
        self.assertEqual(self.app.card_advice.get(), german)

    def test_without_a_card_no_advice(self):
        self.card_runs("2.10.5")
        self.app.store, self.app.info = None, None
        self.app.render()
        self.assertEqual(self.app.card_advice.get(), "")
        self.assertNotEqual(self.app.card_advice_label.winfo_manager(), "pack")

    def test_confirmation_before_rfsuite_below_the_floor(self):
        self.card_runs("2.10.5")
        self.assertTrue(self.install_local(SUITE).endswith("\n\n" + self.unsupported("2.10.5")))
        self.assertNotIn(self.unsupported("2.10.5"), self.install_local(LUA), "the Lua Scripts have no such numbers")
        self.card_runs("2.12.5")
        question = self.install_local(SUITE)
        self.assertNotIn(self.unsupported("2.12.5"), question)
        self.assertNotIn("is recommended", question)

    def test_download_confirmation_below_the_floor(self):
        self.card_runs("2.10.5")
        self.app.include_test.set(True)
        self.app.render()
        row = next(row for row in self.app.rows if row.policy["id"] == "edgetx-suite")
        row.versions.set(row.versions["values"][0])
        row.change_version()
        self.assertIsNotNone(row.selected(), "the catalogue offers a suite version")
        row.checked.set(True)
        self.questions.clear()
        self.app.install()
        self.assertEqual(len(self.questions), 1)
        self.assertTrue(self.questions[0].endswith("\n\n" + self.unsupported("2.10.5")), self.questions[0])


if __name__ == "__main__":
    unittest.main()
