"""Which drive of an Ethos radio is used, the EdgeTX bootloader drive, and the USB hints."""
from pathlib import Path
import tempfile
import unittest

from core import CardStore, recognise
from detect import usb_hint
from ethos_usb import pick


class Drives(unittest.TestCase):
    def test_pick_follows_the_ethos_updater(self):
        sd = ("SD", {"storage": "sdcard", "scripts": True})
        internal = ("INT", {"storage": "radio", "scripts": True})
        flash = ("FLASH", {"storage": "flash", "scripts": True})
        sd_empty = ("SD0", {"storage": "sdcard", "scripts": False})
        self.assertEqual(pick([flash, internal, sd]), "SD")
        self.assertEqual(pick([flash, internal, sd_empty]), "INT")
        self.assertEqual(pick([flash]), "FLASH")
        self.assertIsNone(pick([]))
        # No drive with a scripts folder: no guess, as the Ethos updater.
        self.assertIsNone(pick([sd_empty, ("INT0", {"storage": "radio", "scripts": False})]))

    def test_recognise_names_storage_and_bootloader_drive(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "scripts").mkdir()
            (root / "radio.cpuid").write_text("x")
            info = recognise(CardStore(root))
            self.assertEqual((info["system"], info["storage"], info["scripts"]), ("Ethos", "radio", True))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "INFO_UF2.TXT").write_text("UF2 Bootloader")
            info = recognise(CardStore(root))
            self.assertEqual((info["system"], info["firmwareDrive"]), ("unknown", True))

    def test_usb_hints(self):
        self.assertEqual(usb_hint([(0x1209, 0x4F54)], []), "edgetx-joystick")
        self.assertEqual(usb_hint([], [(0x0483, 0x5750)]), "ethos-debug")
        # ST's generic serial ID is also a flight controller's: no hint.
        self.assertIsNone(usb_hint([], [(0x0483, 0x5740)]))
        self.assertEqual(usb_hint([(0x0483, 0x5740)], []), "ethos-debug")
        self.assertIsNone(usb_hint([], []))


if __name__ == "__main__":
    unittest.main(verbosity=2)
