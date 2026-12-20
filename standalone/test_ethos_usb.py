"""The Ethos storage-mode switch waits for the new card and asks once more if needed."""
import unittest
from unittest.mock import patch

import ethos_usb


class Clock:
    def __init__(self):
        self.now = 0.0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class Switch(unittest.TestCase):
    def test_returns_the_card_that_appears(self):
        clock, sent = Clock(), []
        cards = lambda: [("CARD-A", {"system": "Ethos", "storage": "sdcard", "scripts": True})] if clock.now >= 5 else []
        with patch.object(ethos_usb, "send_request", lambda: sent.append(clock.now)):
            self.assertEqual(ethos_usb.switch_and_wait(cards, clock=clock, sleep=clock.sleep), "CARD-A")
        self.assertEqual(sent, [0.0])

    def test_sends_again_when_the_debug_port_stays(self):
        clock, sent = Clock(), []
        cards = lambda: [("CARD-B", {"system": "Ethos", "storage": "sdcard", "scripts": True})] if clock.now >= 30 else []
        with patch.object(ethos_usb, "send_request", lambda: sent.append(clock.now)), \
             patch.object(ethos_usb, "debug_port_present", lambda: True):
            self.assertEqual(ethos_usb.switch_and_wait(cards, clock=clock, sleep=clock.sleep), "CARD-B")
        self.assertEqual(len(sent), 2)

    def test_a_card_already_there_does_not_count_and_the_wait_ends(self):
        clock = Clock()
        cards = lambda: [("CARD-OLD", {"system": "Ethos", "storage": "sdcard", "scripts": True})]
        with patch.object(ethos_usb, "send_request", lambda: None), \
             patch.object(ethos_usb, "debug_port_present", lambda: False):
            self.assertIsNone(ethos_usb.switch_and_wait(cards, clock=clock, sleep=clock.sleep))
        self.assertGreaterEqual(clock.now, 60)


if __name__ == "__main__":
    unittest.main(verbosity=2)


class WaitForTheScriptsDrive(unittest.TestCase):
    def test_a_drive_without_scripts_first_does_not_win(self):
        clock = Clock()
        def cards():
            found = []
            if clock.now >= 2:
                found.append(("INT", {"system": "Ethos", "storage": "radio", "scripts": False}))
            if clock.now >= 5:
                found.append(("SD", {"system": "Ethos", "storage": "sdcard", "scripts": True}))
            return found
        with patch.object(ethos_usb, "send_request", lambda: None), \
             patch.object(ethos_usb, "debug_port_present", lambda: False):
            self.assertEqual(ethos_usb.switch_and_wait(cards, clock=clock, sleep=clock.sleep), "SD")
