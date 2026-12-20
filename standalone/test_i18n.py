"""The desktop app's language choice and text lookup."""
import unittest

import i18n


class Language(unittest.TestCase):
    def test_choice(self):
        self.assertEqual(i18n.pick(["en", "de"], "de", ["en_US"]), "de")
        self.assertEqual(i18n.pick(["en", "de"], None, ["de_DE.UTF-8"]), "de")
        self.assertEqual(i18n.pick(["en", "de"], None, ["German_Germany"]), "de")
        self.assertEqual(i18n.pick(["en", "de"], None, ["fr-FR", "de-AT"]), "de")
        self.assertEqual(i18n.pick(["en", "de"], "xx", ["fr_FR"]), "en")

    def test_lookup_and_fallback(self):
        i18n.load("de")
        self.assertEqual(i18n.t("card.title"), "Funken-Karte")
        self.assertEqual(i18n.t("packages.installed", version="1.2.3"), "Installiert: 1.2.3")
        self.assertEqual(i18n.t("no.such.key"), "no.such.key")
        i18n.load("en")
        self.assertEqual(i18n.t("card.title"), "Radio card")


if __name__ == "__main__":
    unittest.main(verbosity=2)
