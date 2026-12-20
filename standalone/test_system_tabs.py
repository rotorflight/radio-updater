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


class Window(unittest.TestCase):
    """The desktop window on a settings file of its own."""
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


class SystemTabs(Window):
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


class TabsWithCard(Window):
    """The same window with an EdgeTX card chosen."""
    def setUp(self):
        super().setUp()
        self.card = tempfile.TemporaryDirectory()
        populate(Path(self.card.name), EDGE_CARD)
        self.app.select_card(self.card.name)

    def tearDown(self):
        super().tearDown()
        self.card.cleanup()

    def row(self, package):
        return next(row for row in self.app.rows if row.policy["id"] == package)

    def test_a_switch_by_the_pilot_away_from_the_card_is_logged_once(self):
        line = "Switched to the Ethos tab; the selected card is an EdgeTX card"
        self.app.choose_tab("Ethos")
        self.app.render()
        self.app.include_test.set(True)
        self.app.toggle_test()
        self.assertEqual(self.log().count(line), 1)
        self.app.choose_tab("EdgeTX")
        self.assertNotIn("Switched to the EdgeTX tab", self.log(), "back to the card's own tab is nothing to report")

    def test_a_tick_survives_a_round_trip_and_a_hidden_one_is_not_installed(self):
        scripts = self.row("lua-scripts")
        scripts.checked.set(False)
        scripts.ticked()
        suite = self.row("edgetx-suite")
        suite.checked.set(False)
        suite.ticked()
        scripts.checked.set(True)
        scripts.ticked()
        self.app.choose_tab("Ethos")
        self.assertEqual(str(self.app.install_button["state"]), "disabled", "a tick on the hidden tab is not installable")
        with patch.object(self.app, "confirm", side_effect=AssertionError("nothing to install")):
            self.app.install()
        self.app.choose_tab("EdgeTX")
        self.assertTrue(scripts.checked.get(), "the tick is kept")
        self.assertFalse(suite.checked.get(), "and so is the untick")
        self.assertEqual(str(self.app.install_button["state"]), "normal")

    def test_the_local_zip_package_is_one_of_the_open_tab(self):
        self.app.local_package.set("lua-scripts")
        self.app.choose_tab("Ethos")
        self.assertEqual(self.app.local_package.get(), "ethos-suite")
        self.assertEqual(str(self.app.local_button["state"]), "disabled", "an EdgeTX card takes no Ethos ZIP")
        self.app.choose_tab("EdgeTX")
        self.assertIn(self.app.local_package.get(), ("edgetx-suite", "lua-scripts"))
        self.assertEqual(str(self.app.local_button["state"]), "normal")

    def test_the_tabs_are_reached_and_opened_by_keyboard(self):
        self.root.deiconify()
        edgetx, ethos = self.app.tab_buttons["EdgeTX"], self.app.tab_buttons["Ethos"]
        self.assertTrue(int(str(edgetx["takefocus"])) and int(str(ethos["takefocus"])))
        edgetx.focus_force()
        self.root.update()
        edgetx.event_generate("<Right>")
        self.root.update()
        self.assertIs(self.root.focus_get(), ethos)
        self.assertEqual(self.app.system_tab.get(), "EdgeTX", "moving the focus opens nothing")
        ethos.event_generate("<Return>")
        self.root.update()
        self.assertEqual(self.app.system_tab.get(), "Ethos")
        ethos.event_generate("<Home>")
        self.root.update()
        self.assertIs(self.root.focus_get(), edgetx)
        edgetx.event_generate("<space>")
        self.root.update()
        self.assertEqual(self.app.system_tab.get(), "EdgeTX")


if __name__ == "__main__":
    unittest.main(verbosity=2)
