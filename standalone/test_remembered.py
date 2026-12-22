"""What the desktop app remembers between starts, and the activity log that is closed until needed."""
from pathlib import Path
import tempfile
import tkinter as tk
import unittest
from unittest.mock import patch

import i18n
from app import App, catalogue_path
from core import CardStore, Catalogue, recognise
from self_test import EDGE_CARD, populate


class Remembered(unittest.TestCase):
    def setUp(self):
        try:
            self.root = tk.Tk()
        except tk.TclError as error:
            self.skipTest(f"no display: {error}")
        self.root.withdraw()
        self.settings = tempfile.TemporaryDirectory()
        saved = patch.object(i18n, "settings_path", lambda: Path(self.settings.name) / "settings.json")
        saved.start()
        self.addCleanup(self.settings.cleanup)
        self.addCleanup(saved.stop)
        self.errors = []
        dialog = patch("app.messagebox.showerror", lambda _title, message, **_: self.errors.append(message))
        dialog.start()
        self.addCleanup(dialog.stop)
        i18n.load("en")
        self.catalogue = Catalogue(catalogue_path())
        # Two languages of one release, whatever the generated catalogue holds.
        first = next(row for row in self.catalogue.releases if row["packageId"] == "edgetx-suite")
        self.catalogue.releases = [dict(first, tag="release/9.0.0", version="9.0.0", channel="release", language=language,
                                        file=f"packages/edgetx-suite/{language}.zip") for language in ("en", "de")]
        self.app = App(self.root, self.catalogue, first=False)

    def tearDown(self):
        if hasattr(self, "root"):
            for pending in self.root.tk.splitlist(self.root.tk.call("after", "info")):
                self.root.after_cancel(pending)
            self.root.destroy()

    def restart(self):
        for widget in self.root.winfo_children():
            widget.destroy()
        self.app = App(self.root, self.catalogue, first=False)

    def row(self):
        return next(row for row in self.app.rows if row.policy["id"] == "edgetx-suite")

    def test_include_test_versions_is_remembered(self):
        self.assertFalse(self.app.include_test.get())
        with patch.object(self.app, "discover_development"):
            self.app.test_toggle.invoke()
        self.restart()
        self.assertTrue(self.app.include_test.get())
        self.app.test_toggle.invoke()
        self.restart()
        self.assertFalse(self.app.include_test.get())

    def test_a_language_chosen_by_hand_is_remembered_and_the_card_wins(self):
        self.assertEqual(self.row().selected()["language"], "en")
        self.assertIsNone(i18n.setting("packageLanguages"), "nothing is stored before the pilot chooses")
        self.row().languages.set("de")
        self.row().languages.event_generate("<<ComboboxSelected>>")
        self.assertEqual(i18n.setting("packageLanguages"), {"edgetx-suite": "de"})
        self.restart()
        self.assertEqual(self.row().selected()["language"], "de")
        with tempfile.TemporaryDirectory() as card:
            populate(Path(card), EDGE_CARD)
            self.app.store = CardStore(card)
            self.app.info = dict(recognise(self.app.store), packages={"edgetx-suite": ("8.0.0", "en")})
            self.row().forget()
            self.app.render()
            self.assertEqual(self.row().selected()["language"], "en", "the card's language wins")
            self.app.store = None
        self.assertEqual(i18n.setting("packageLanguages"), {"edgetx-suite": "de"}, "and does not replace the pilot's choice")

    def test_the_log_is_closed_until_the_pilot_opens_it_or_an_error_does(self):
        self.assertFalse(self.app.log_body.winfo_manager())
        self.app.log_line("written while closed")
        self.app.log_toggle.invoke()
        self.assertTrue(self.app.log_body.winfo_manager())
        self.assertIn("written while closed", self.app.log.get("1.0", "end"))
        self.app.log_toggle.invoke()
        self.assertFalse(self.app.log_body.winfo_manager())
        self.app.events.put(("error", "the card is gone"))
        self.app.poll()
        self.assertEqual(self.errors, ["the card is gone"])
        self.assertTrue(self.app.log_body.winfo_manager(), "an error opens it")


if __name__ == "__main__":
    unittest.main(verbosity=2)
