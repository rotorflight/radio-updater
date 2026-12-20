"""The EdgeTX and Ethos tabs of the desktop app: the same rule as the web page (first visit EdgeTX,
the last choice remembered, the recognised card's system chosen by itself)."""
import gc
from pathlib import Path
import tempfile
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
from core import Catalogue
from self_test import EDGE_CARD, ETHOS_CARD, populate


class SystemTabs(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        self.settings = tempfile.TemporaryDirectory()
        self.patches = [patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json"),
                        patch("tkinter.messagebox.showwarning"), patch("tkinter.messagebox.showerror")]
        for item in self.patches:
            item.start()
        i18n.load("en", remember=True)
        self.app = self.open()

    def open(self):
        return App(self.root, Catalogue(catalogue_path()), first=False)

    def tearDown(self):
        if hasattr(self, "root"):
            self.root.destroy()
            del self.app, self.root
            gc.collect()
            for item in reversed(self.patches):
                item.stop()
            i18n.load("en")
            self.settings.cleanup()

    def shown(self):
        return [row.policy["id"] for row in self.app.rows if row.border.winfo_manager()]

    def log(self):
        return self.app.log.get("1.0", "end")

    def test_first_visit_is_edgetx_and_shows_its_packages_only(self):
        self.assertEqual(self.app.system_tab.get(), "EdgeTX")
        self.assertEqual(self.shown(), ["edgetx-suite", "lua-scripts"])
        self.assertFalse(self.app.switch_ethos.winfo_manager(), "no Ethos step on the EdgeTX tab")
        self.assertEqual([str(button["text"]) for button in self.app.tab_buttons.values()], ["EdgeTX", "Ethos"])
        self.assertEqual(len({str(button["style"]) for button in self.app.tab_buttons.values()}), 1, "both tabs alike")

    def test_a_chosen_tab_shows_its_packages_and_is_remembered(self):
        self.app.choose_tab("Ethos")
        self.assertEqual(self.shown(), ["ethos-suite"])
        self.assertEqual(list(self.app.local_package["values"]), ["ethos-suite"])
        self.assertEqual(i18n.setting("systemTab"), "Ethos")
        self.assertEqual(i18n.setting("language"), "en", "the other settings are kept")
        for widget in self.root.winfo_children():
            widget.destroy()
        self.app = self.open()
        self.assertEqual(self.app.system_tab.get(), "Ethos")

    def test_a_card_of_the_other_system_switches_the_tab_and_says_so(self):
        with tempfile.TemporaryDirectory() as directory:
            populate(Path(directory), ETHOS_CARD)
            self.app.select_card(directory)
            self.assertEqual(self.app.system_tab.get(), "Ethos")
            self.assertIn("switched to the Ethos tab", self.log())
            self.assertEqual(self.shown(), ["ethos-suite"])
            # The pilot looks at the other tab: its packages do not fit the card, and that is said.
            self.app.choose_tab("EdgeTX")
            self.assertEqual(self.shown(), [])
            self.assertIn("Ethos card", self.app.other_card.get())
        with tempfile.TemporaryDirectory() as directory:
            populate(Path(directory), EDGE_CARD)
            self.app.choose_tab("Ethos")
            self.app.select_card(directory)
            self.assertEqual(self.app.system_tab.get(), "EdgeTX")
            self.assertIn("switched to the EdgeTX tab", self.log())

    def test_a_card_of_the_open_tab_switches_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            populate(Path(directory), EDGE_CARD)
            self.app.select_card(directory)
        self.assertNotIn("switched to", self.log())


if __name__ == "__main__":
    unittest.main(verbosity=2)
