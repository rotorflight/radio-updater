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
from core import CardStore, Catalogue, recognise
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

    def test_a_local_zip_is_taken_on_the_tab_of_the_card(self):
        self.assertFalse(hasattr(self.app, "local_package"), "the package of a local ZIP is detected, not chosen")
        self.app.choose_tab("Ethos")
        self.assertEqual(str(self.app.local_button["state"]), "disabled", "an EdgeTX card takes no ZIP on the Ethos tab")
        self.app.choose_tab("EdgeTX")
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



class SourceTabs(Window):
    """Download | Local ZIP beside the system tabs: the same rule as the web page."""
    def source(self):
        return "local" if self.app.local.winfo_manager() else "download" if self.app.download.winfo_manager() else None

    def test_download_is_first_and_each_tab_shows_its_own_panel(self):
        self.assertEqual([str(button["text"]) for button in self.app.source_buttons.values()], ["Download", "Local ZIP"])
        self.assertEqual((self.app.source_tab.get(), self.source()), ("download", "download"))
        self.app.source_buttons["local"].invoke()
        self.assertEqual((self.app.source_tab.get(), self.source()), ("local", "local"))
        self.assertFalse(self.app.download.winfo_manager(), "the package list is hidden on Local ZIP")
        self.app.source_buttons["download"].invoke()
        self.assertEqual(self.source(), "download")

    def test_the_choice_is_kept_per_system_tab_and_remembered(self):
        self.app.source_buttons["local"].invoke()
        self.app.choose_tab("Ethos")
        self.assertEqual(self.source(), "download", "the Ethos tab keeps its own choice")
        self.app.choose_tab("EdgeTX")
        self.assertEqual(self.source(), "local")
        self.assertEqual(i18n.setting("sourceTabs"), {"EdgeTX": "local", "Ethos": "download"})
        for widget in self.root.winfo_children():
            widget.destroy()
        self.app = self.open()
        self.assertEqual((self.app.system_tab.get(), self.source()), ("EdgeTX", "local"))
        self.app.choose_tab("Ethos")
        self.assertEqual(self.source(), "download")

    def test_a_language_change_keeps_the_choice(self):
        self.app.source_buttons["local"].invoke()
        self.app.language.set("Deutsch")
        self.app.change_language()
        self.assertEqual([str(button["text"]) for button in self.app.source_buttons.values()], ["Download", "Lokale ZIP"])
        self.assertEqual(self.source(), "local")

    def test_the_source_tabs_are_reached_and_opened_by_keyboard(self):
        self.root.deiconify()
        download, local = self.app.source_buttons["download"], self.app.source_buttons["local"]
        self.assertTrue(int(str(download["takefocus"])) and int(str(local["takefocus"])))
        download.focus_force()
        self.root.update()
        download.event_generate("<Right>")
        self.root.update()
        self.assertIs(self.root.focus_get(), local)
        self.assertEqual(self.source(), "download", "moving the focus opens nothing")
        local.event_generate("<Return>")
        self.root.update()
        self.assertEqual(self.source(), "local")
        local.event_generate("<End>")
        self.root.update()
        self.assertIs(self.root.focus_get(), local)
        local.event_generate("<Home>")
        self.root.update()
        self.assertIs(self.root.focus_get(), download)
        download.event_generate("<space>")
        self.root.update()
        self.assertEqual(self.source(), "download")
        self.assertEqual(self.app.system_tab.get(), "EdgeTX", "the system tab is not touched")

    def test_both_install_buttons_are_in_view_without_scrolling(self):
        """In the window as it opens and in its smallest size, with a card and every EdgeTX package listed."""
        card = tempfile.TemporaryDirectory()
        self.addCleanup(card.cleanup)
        populate(Path(card.name), EDGE_CARD)
        self.app.store = CardStore(card.name)
        self.app.info = recognise(self.app.store)
        self.app.include_test.set(True)
        self.root.deiconify()
        self.app.render()
        self.assertEqual([row.versions.winfo_manager() for row in self.app.rows if row.border.winfo_manager()], ["grid", "grid"])
        bottom = lambda widget: widget.winfo_rooty() + widget.winfo_height()
        page = self.app.page_layout.master.master.master  # the scrolling part of the window
        for size in ("1100x880", "900x700"):
            for source, button in (("download", self.app.install_button), ("local", self.app.local_button)):
                with self.subTest(size=size, source=source):
                    self.root.geometry(size)
                    self.app.source_buttons[source].invoke()
                    self.root.update()
                    self.assertTrue(button.winfo_ismapped())
                    # That of the packages stands below the part that scrolls, whatever is listed in it.
                    self.assertLessEqual(bottom(button), bottom(page) if source == "local" else bottom(self.root))
                    self.assertTrue(source == "local" or button.winfo_rooty() >= bottom(page))

    def test_both_rows_of_tabs_share_one_line_and_nothing_is_cut_off_in_the_smallest_window(self):
        self.root.deiconify()
        for code, name in i18n.languages.items():
            with self.subTest(language=code):
                self.app.language.set(name)
                self.app.change_language()
                self.root.geometry("900x700")
                self.root.update()
                self.assertEqual(i18n.current(), code)
                tabs = [*self.app.tab_buttons.values(), *self.app.source_buttons.values()]
                self.assertEqual(len({tab.winfo_rooty() for tab in tabs}), 1)
                self.assertLess(self.app.tab_buttons["Ethos"].winfo_rootx(), self.app.source_buttons["download"].winfo_rootx())
                title, sentence = self.app.intro.winfo_children()
                self.assertGreater(sentence.winfo_rootx(), title.winfo_rootx() + title.winfo_width())
                self.assertLess(sentence.winfo_rooty(), title.winfo_rooty() + title.winfo_height())
                right = self.root.winfo_rootx() + self.root.winfo_width()
                for widget in (*tabs, title, sentence):
                    self.assertGreaterEqual(widget.winfo_width(), widget.winfo_reqwidth(), widget["text"])
                    self.assertGreaterEqual(widget.winfo_height(), widget.winfo_reqheight(), widget["text"])
                    self.assertLessEqual(widget.winfo_rootx() + widget.winfo_width(), right, widget["text"])

    def test_a_long_sentence_beside_the_title_takes_a_second_line(self):
        self.root.deiconify()
        self.root.geometry("900x700")
        self.root.update()
        title, sentence = self.app.intro.winfo_children()
        one = sentence.winfo_height()
        sentence.configure(text=sentence["text"] * 3)
        self.root.update()
        self.assertGreater(sentence.winfo_height(), one)
        self.assertLessEqual(sentence.winfo_rootx() + sentence.winfo_width(), self.root.winfo_rootx() + self.root.winfo_width())

    def test_disabled_while_busy(self):
        self.app.busy = True
        self.app.availability()
        self.assertEqual({str(button["state"]) for button in self.app.source_buttons.values()}, {"disabled"})
        self.app.busy = False
        self.app.availability()
        self.assertEqual({str(button["state"]) for button in self.app.source_buttons.values()}, {"normal"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
