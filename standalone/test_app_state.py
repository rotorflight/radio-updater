"""The desktop window keeps the pilot's choices across a language switch, starts over on a new
card, and keeps the installation status in sight in a short window."""
from pathlib import Path
import platform
import re
import tempfile
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path, version_label
from core import CardStore, Catalogue, recognise
from self_test import EDGE_CARD, populate


class AppState(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        # The language choice is saved; keep it out of the real settings file.
        self.settings = tempfile.TemporaryDirectory()
        self.saved = patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json")
        self.saved.start()
        i18n.load("en")
        self.card = tempfile.TemporaryDirectory()
        populate(Path(self.card.name), EDGE_CARD)
        self.app = App(self.root, Catalogue(catalogue_path()))
        self.app.store = CardStore(self.card.name)
        self.app.info = recognise(self.app.store)
        self.app.render()

    def tearDown(self):
        if hasattr(self, "root"):
            self.root.destroy()
            self.card.cleanup()
            i18n.load("en")
            self.saved.stop()
            self.settings.cleanup()

    def row(self, package="lua-scripts"):
        return next(row for row in self.app.rows if row.policy["id"] == package)

    def choose_second_version(self):
        row = self.row()
        values = row.versions["values"]
        self.assertGreater(len(values), 1, "the catalogue offers two releases of the Lua scripts")
        row.versions.set(values[1])
        row.versions.event_generate("<<ComboboxSelected>>")  # as the pilot's click does
        return row.selected()["file"]

    def test_language_switch_keeps_choices(self):
        chosen = self.choose_second_version()
        self.app.language.set("Deutsch")
        self.app.change_language()
        self.assertEqual(i18n.current(), "de")
        self.assertEqual(self.row().selected()["file"], chosen)
        self.assertTrue(self.row().checked.get())

    def test_the_cards_part_names_previous_code(self):
        self.app.info["leftovers"] = []
        self.app.render()
        self.assertNotIn("Previous code", self.app.card_label.get(), "only where there is some")
        # Beside the suite in rfsuite-core, which runs, and an RF2 folder without a version.
        populate(Path(self.card.name), {"SCRIPTS/TOOLS/rfsuite/readme.txt": "old"})
        self.app.inspect()
        self.assertEqual(self.app.card_label.get().split("\n")[-1], "Previous code: SCRIPTS/TOOLS/rfsuite, SCRIPTS/RF2", "below the packages")
        self.app.language.set("Deutsch")
        self.app.change_language()
        self.assertIn("\nAlter Code: SCRIPTS/TOOLS/rfsuite, SCRIPTS/RF2", self.app.card_label.get())

    def test_a_saved_log_begins_with_the_updater_and_the_system(self):
        self.app.log_line("a line")
        self.app.language.set("Deutsch")
        self.app.change_language()
        path = Path(self.settings.name) / "log.txt"
        with patch("app.filedialog.asksaveasfilename", return_value=str(path)):
            self.app.save_log()
        log = path.read_text(encoding="utf-8")
        self.assertRegex(log.split("\n")[0], r"^\[\d\d:\d\d:\d\d\] " + re.escape(
            f"Updater {version_label()} | {platform.platform()} | Python {platform.python_version()}, Tk {self.root.getvar('tk_patchLevel')}") + "$")
        self.assertEqual(log.count("] Updater "), 1, "once, also after a change of language")

    def test_new_card_starts_over(self):
        self.choose_second_version()
        for row in self.app.rows:
            row.forget()
        self.app.render()
        self.assertEqual(self.row().selected()["file"], self.row().visible[0]["file"])

    def test_status_stays_visible_in_a_short_window(self):
        self.root.deiconify()
        self.root.geometry("900x600")
        self.app.include_test.set(True)
        self.app.render()
        self.root.update()
        bar = self.app.progress
        self.assertTrue(bar.winfo_ismapped())
        self.assertLessEqual(bar.winfo_rooty() + bar.winfo_height(), self.root.winfo_rooty() + self.root.winfo_height())


if __name__ == "__main__":
    unittest.main(verbosity=2)
