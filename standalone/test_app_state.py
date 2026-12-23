"""The desktop window keeps the pilot's choices across a language switch, starts over on a new
card, and keeps the installation status in sight in a short window."""
from pathlib import Path
import tempfile
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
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
