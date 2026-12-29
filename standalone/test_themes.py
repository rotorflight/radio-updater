"""The dashboard themes in the desktop app: the cases shared with the web page (test/theme-cases.json), the writer
cut short at every change of the card, and the panel, of which nothing is there until the pilot asks for it."""
import contextlib
import copy
from datetime import datetime
import json
from pathlib import Path
import tempfile
import threading
import time
import tkinter as tk
from _tkinter import DONT_WAIT
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import core
import i18n
import themes
from core import CardStore, Catalogue, Installer, local_release
from mac_card import mac_card
from self_test import CATALOGUE, SUITE, archive, populate
from test_system_tabs import Window

FIXTURE = Path(__file__).resolve().parents[1] / "test" / "themes"
RAW = (FIXTURE / "themes.json").read_bytes()
INDEX = themes.validate_index(json.loads(RAW))
CASES = json.loads((FIXTURE.parent / "theme-cases.json").read_text(encoding="utf-8"))
THEMES = {theme["id"]: theme for theme in INDEX["themes"]}
TILES = THEMES["demo-tiles"]
POLICIES = Catalogue(CATALOGUE).policies
CARD = {"RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n", "MODELS/model.yml": "pilot model",
        "SCRIPTS/RFSUITE/user/preferences.lua": "pilot settings", "SCRIPTS/RFSUITE/user/dashboard/mine/init.lua": "the pilot's own theme"}
SUITE_ON_CARD = {"SCRIPTS/TOOLS/rfsuite.lua": "/SCRIPTS/RFSUITE/core", "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 0\n",
                 "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "de"'}
LOCALE = "SCRIPTS/RFSUITE/core/lib/system_locale.lua"
NEW, OLD = "SCRIPTS/RFSUITE/user/dashboard", "SCRIPTS/TOOLS/rfsuite.user/dashboard"


def suite(tag="snapshot/0.3.0", language="de"):
    return dict(next(entry for entry in INDEX["suites"] if entry["tag"] == tag), language=language)


def published(url, limit, timeout=20):
    """What the page build publishes, from the fixture themes."""
    path = url.removeprefix(themes.ADDRESS)
    if path == "themes.json":
        return RAW
    _, commit, theme, rest = path.split("/", 3)
    assert commit == INDEX["commit"]
    return (FIXTURE / "repository" / "themes" / theme / rest).read_bytes()


def prepared(theme=TILES, on=None):
    with patch.object(themes, "fetch", published):
        return themes.prepare_theme(INDEX, theme, on or suite())


class Cut(OSError):
    """The card is gone in the middle of the work."""


class Shared(unittest.TestCase):
    def test_the_suite_on_the_card(self):
        for case in CASES["releases"]:
            with self.subTest(case["name"]):
                found = case["installed"] and (case["installed"]["version"], case["installed"]["language"])
                self.assertEqual(themes.suite_release(INDEX, found, (case["installed"] or {}).get("uncertain", False)), case["suite"])

    def test_the_files_on_the_card(self):
        for case in CASES["cards"]:
            with self.subTest(case["name"]), tempfile.TemporaryDirectory() as directory:
                populate(Path(directory), dict(CASES["card"], **case["files"]))
                store = CardStore(directory)
                self.assertEqual(themes.suite_release(INDEX, themes.suite_on_card(store, core.recognise(store)["packages"].get("edgetx-suite"))), case["suite"])

    def test_a_row(self):
        for case in CASES["offers"]:
            with self.subTest(case["name"]):
                theme = case["theme"] and dict(THEMES[case["theme"]], **case.get("change", {}))
                installed = case["installed"] and dict(folder="x", record=None if case["installed"] == "own" else case["installed"])
                self.assertEqual(themes.theme_offer(theme, case["suite"] and suite(*case["suite"]), installed), case["offer"])

    def test_what_is_new(self):
        for case in CASES["news"]:
            with self.subTest(case["name"]):
                theme, record = dict(TILES, **case.get("change", {})), case["installed"]
                offer = themes.theme_offer(theme, suite(), record and dict(folder="x", record=record))
                since, changes = themes.theme_news(theme, offer, record)
                self.assertEqual((since, [change["version"] for change in changes]), (case["since"], case["versions"]))

    def test_a_word_on_a_theme_that_is_not_as_expected_counts_as_not_there(self):
        def words(**change):
            value = copy.deepcopy(INDEX)
            value["themes"][2].update(change)
            found = themes.validate_index(value)["themes"][2]
            return found.get("about"), found.get("changes")
        written = json.loads(RAW)["themes"][2]  # by the build
        self.assertEqual((words(), len(written["changes"])), ((written["about"], written["changes"]), 4))
        longest = "\U0001f681" * 3000, [dict(version="1.0.0", text="\U0001f681" * 1000)]
        self.assertEqual(words(about=longest[0], changes=longest[1]), longest)
        for about in (5, None, "", {"en": "x"}, "x" * 3001):
            self.assertEqual(words(about=about), (None, TILES["changes"]))
        for changes in (5, None, {"1.0.0": "x"}, ["x"], [{"version": "1.0.0"}], [{"version": "1.0.0", "text": {"en": "x"}}], [*TILES["changes"], {"version": 1, "text": "x"}]):
            self.assertEqual(words(changes=changes), (TILES["about"], None))

    def test_the_texts(self):
        for case in CASES["texts"]:
            with self.subTest(case["name"]):
                if case["result"] is None:
                    with self.assertRaisesRegex(ValueError, "A text of the theme is missing"):
                        themes.put_texts_in(case["source"].encode(), case["table"])
                else:
                    self.assertEqual(themes.put_texts_in(case["source"].encode(), case["table"]).decode(), case["result"])

    def test_a_list_that_is_not_what_the_page_build_writes(self):
        def change(work):
            value = copy.deepcopy(INDEX)
            work(value, value["themes"][2])
            return value
        for name, work in {
            "format": lambda value, _: value.update(format=2), "date": lambda value, _: value.update(generatedAt="yesterday"),
            "commit": lambda value, _: value.update(commit="../x"), "tag": lambda value, _: value["suites"][0].update(tag="master"),
            "the same id twice": lambda value, _: value["themes"].append(value["themes"][0]), "id": lambda _, theme: theme.update(id="../../RFUPDATE"),
            "path": lambda _, theme: theme["files"][0].update(path="../init.lua"), "digest": lambda _, theme: theme["files"][0].update(sha256="x"),
            "no init.lua": lambda _, theme: theme.update(files=[file for file in theme["files"] if file["path"] != "init.lua"]),
            "a record of its own": lambda _, theme: theme["files"][0].update(path="Installed.json"),
            "two names in other casing": lambda _, theme: theme["files"].append(dict(theme["files"][0], path=theme["files"][0]["path"].upper())),
            "size": lambda _, theme: theme["files"][0].update(size=2 * 1024 * 1024),
            "a folder of the record's name": lambda _, theme: theme["files"][0].update(path="installed.json/a.lua"),
            **{f"a name written to beside a file, {path}": lambda _, theme, path=path: theme["files"][0].update(path=path)
               for path in ("Installed.json.crswap/a.lua", "init.lua.crswap/a.lua", "._init.lua", "img/._a.png/b.lua", ".DS_Store/a.lua")},
            "without a word on who maintains it": lambda _, theme: theme.pop("maintained"), "maintained in words": lambda _, theme: theme.update(maintained="yes"),
            "format true": lambda value, _: value.update(format=True), "themes no list": lambda value, _: value.update(themes={}),
            "contract": lambda _, theme: theme.update(contract=2 ** 53),
            "a name outside ASCII": lambda _, theme: theme["files"][0].update(path="größe.lua"),
            "a date without its time": lambda value, _: value.update(generatedAt="2026-12-26"),
            "a fourth picture": lambda _, theme: theme["pictures"].append(dict(theme["pictures"][0], path="more.png")),
            "another picture": lambda _, theme: theme["pictures"][0].update(path="other.png"),
            "the record's name further down": lambda _, theme: theme["files"][0].update(path="a/Installed.json/b.lua"),
            "texts and missing ones": lambda _, theme: theme["suites"]["snapshot/0.3.0"].update(missing=["x"]),
            "texts": lambda _, theme: theme["suites"]["snapshot/0.3.0"]["texts"]["de"].update({"@i18n(theme.signal):upper()@": 5}),
            "no themes": lambda value, _: value.pop("themes"),
        }.items():
            with self.subTest(name), self.assertRaisesRegex(ValueError, "Invalid list of themes"):
                themes.validate_index(change(work))

    def test_the_files_are_checked_and_carry_the_texts(self):
        files = {file["path"]: file["data"].decode() for file in prepared()}
        self.assertIn('title = "EMPFANG AUSSEN"', files["preflight.lua"])
        self.assertIn('"Kachel \\"Akku\\""', files["configure.lua"])
        self.assertFalse([path for path, text in files.items() if "@i18n" in text])

        def damaged(url, limit, timeout=20):
            data = published(url, limit)
            return b" " * len(data) if url.endswith("tiles.lua") else data

        def gone(url, limit, timeout=20):
            raise HTTPError(url, 404, "Not Found", None, None)
        with patch.object(themes, "fetch", damaged), self.assertRaisesRegex(ValueError, "File verification failed: tiles.lua"):
            themes.prepare_theme(INDEX, TILES, suite())
        with patch.object(themes, "fetch", gone), self.assertRaises(themes.ThemesChanged):
            themes.prepare_theme(INDEX, TILES, suite())


UNASKED = object()


class Writing(unittest.TestCase):
    def card(self, files=CARD, suite_on_card=SUITE_ON_CARD):
        """With the suite the themes are prepared for."""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        populate(self.root, dict(suite_on_card, **files))
        return self.root

    def installer(self):
        return themes.ThemeInstaller(POLICIES, CardStore(self.root))

    def unasked(self, theme="demo-tiles"):
        """What a pilot agrees to who has seen no question: nothing, where there is one."""
        question = self.question(theme)
        return None if question and question[0] else question

    def install(self, theme=TILES, on=None, files=None, agreed=UNASKED):
        """The suite on the card gets the language of `on` first."""
        baked = self.root / LOCALE
        if on and baked.is_file() and on["language"] not in baked.read_text():
            baked.write_text(f'local BAKED = "{on["language"]}"')
        self.installer().install(INDEX, theme, on or suite(), files or prepared(on=on), self.unasked(theme["id"]) if agreed is UNASKED else agreed)

    def remove(self, agreed=UNASKED):
        self.installer().remove("demo-tiles", self.unasked() if agreed is UNASKED else agreed)

    def question(self, theme="demo-tiles"):
        return themes.theme_question(CardStore(self.root), theme)

    def kind(self, theme="demo-tiles"):
        question = self.question(theme)
        return question and question[0]

    def contents(self, below=""):
        base = self.root / below
        return {path.relative_to(base).as_posix(): path.read_bytes() for path in sorted(base.rglob("*")) if path.is_file()}

    def state(self):
        return themes.installed_themes(CardStore(self.root)).get("demo-tiles")

    def test_the_folder_is_the_one_rfsuite_reads(self):
        for files, folder in (({}, NEW), ({"SCRIPTS/TOOLS/rfsuite.user/preferences.lua": "old"}, OLD),
                              ({"SCRIPTS/TOOLS/rfsuite.user/preferences.lua": "old", "SCRIPTS/RFSUITE/user/moved.txt": "moved"}, NEW)):
            with self.subTest(files=files):
                self.card(dict(CARD, **files))
                self.install()
                self.assertTrue((self.root / folder / "demo-tiles" / "init.lua").is_file())
                self.assertEqual(self.state()["record"]["state"], "installed")

    def test_installed_updated_and_removed(self):
        self.card()
        before, files = self.contents(), prepared()
        self.install(files=files)
        on_card = self.contents(NEW + "/demo-tiles")
        # The same bytes as the web page writes: its tests hold it to this file too.
        self.assertEqual(on_card.pop("installed.json"), (FIXTURE / "installed.json").read_bytes().rstrip(b"\n"))
        self.assertEqual(on_card, {file["path"]: file["data"] for file in files})
        self.assertFalse((self.root / "RFUPDATE").exists(), "nothing of the updater is left beside it")
        picture = dict(path="img/a.png", size=3, sha256=core.sha(b"png"), data=b"png")
        english = [file for file in prepared(on=suite(language="en")) if file["path"] != "tiles.lua"]
        self.install(dict(TILES, version="1.2.0"), suite(language="en"), english + [picture])
        self.assertEqual(set(self.contents(NEW + "/demo-tiles")), {file["path"] for file in english} | {"img/a.png", "installed.json"})
        self.install(on=suite())
        self.assertFalse((self.root / NEW / "demo-tiles" / "img").exists())
        self.remove()
        self.assertEqual(self.contents(), before)
        self.assertFalse((self.root / NEW / "demo-tiles").exists())

    def test_a_folder_that_is_named_like_the_record(self):
        self.card(dict(CARD, **{NEW + "/odd/installed.json/init.lua": "a folder of that name"}))
        store = CardStore(self.root)
        self.assertIsNone(themes.installed_themes(store)["odd"]["record"])
        self.assertEqual(self.kind("odd"), "own")

    def test_hundreds_of_files(self):
        picture = b"a small picture"
        many = dict(TILES, files=TILES["files"] + [dict(path=f"img/{i}.png", size=len(picture), sha256=core.sha(picture)) for i in range(394)])
        asked, broken = [], []

        def fetch(url, limit, timeout=20):
            asked.append(url)
            return b"x" if url.endswith(tuple(broken or ["?"])) else picture if "/img/" in url else published(url, limit)
        with patch.object(themes, "fetch", fetch):
            files = themes.prepare_theme(INDEX, many, suite())
            self.assertEqual([file["path"] for file in files], [file["path"] for file in many["files"]])
            asked.clear()
            broken.append("img/20.png")
            with self.assertRaisesRegex(ValueError, "File verification failed: img/20.png"):
                themes.prepare_theme(INDEX, many, suite())
            self.assertLess(len(asked), 400, "the others are not asked for any more")
        self.card()
        self.install(many, files=files)
        self.assertEqual(len(self.state()["record"]["files"]), 400)

    def test_a_pilots_own_theme(self):
        self.card(dict(CARD, **{NEW + "/Demo-Tiles/init.lua": "mine", NEW + "/Demo-Tiles/sub/x.lua": "mine too"}))
        before = self.contents()
        self.assertEqual(self.kind(), "own")
        own = self.question()
        for agreed in (None, ("own", "0" * 64)):
            with self.assertRaisesRegex(ValueError, "folder has changed"):
                self.install(agreed=agreed)
        for agreed in (None, ("changed", "0" * 64), own):
            with self.assertRaisesRegex(ValueError, "folder has changed|Refusing to remove"):
                self.remove(agreed)
        self.assertEqual(self.contents(), before)
        for content in ("", "{", '{"format":1,"state":"installed","id":"other"}'):
            populate(self.root, {NEW + "/Demo-Tiles/installed.json": content})
            self.assertEqual(self.kind(), "own", content)
        # The yes was for what was there then: a file that came, changed or went since is asked about again.
        folder, seen = self.root / NEW / "Demo-Tiles", self.question()
        for change in (lambda: (folder / "new.lua").write_text("came"), lambda: (folder / "init.lua").write_text("mime"), lambda: (folder / "sub" / "x.lua").unlink()):
            kept = self.contents()
            change()
            now = self.contents()
            with self.assertRaisesRegex(ValueError, "folder has changed"):
                self.install(agreed=seen)
            self.assertEqual(self.contents(), now)
            for path in set(now) - set(kept):
                (self.root / path).unlink()
            for path, data in kept.items():
                (self.root / path).write_bytes(data)
        (folder / "._init.lua").write_text("macOS put it there meanwhile")
        self.install(agreed=seen)
        self.assertIsNone(self.kind())

    def test_a_theme_changed_by_hand(self):
        for path in ("preflight.lua", "notes.txt", "sub/a.lua", "._notes", "notes.crswap", "deleted"):
            with self.subTest(path):
                self.card()
                self.install()
                if path == "deleted":
                    (self.root / NEW / "demo-tiles" / "preflight.lua").unlink()
                else:
                    populate(self.root, {f"{NEW}/demo-tiles/{path}": "by hand"})
                self.assertEqual(self.kind(), "changed")
                for work in (self.install, self.remove):
                    with self.assertRaisesRegex(ValueError, "folder has changed"):
                        work()
                self.assertEqual(self.contents(NEW + "/demo-tiles").get(path), None if path == "deleted" else b"by hand")
                self.remove(self.question())
                self.assertFalse((self.root / NEW / "demo-tiles").exists())

    def test_not_beside_an_unfinished_installation_or_on_another_card(self):
        self.card(suite_on_card={})
        data = archive(SUITE)
        with patch.object(Installer, "write_directly", side_effect=Cut("cut")), self.assertRaises(Cut):
            Installer(POLICIES, CardStore(self.root)).install(local_release("edgetx-suite", "local.zip", data), data)
        before = self.contents()
        with self.assertRaisesRegex(ValueError, "Finish or cancel the existing updater transaction first"):
            self.install()
        self.assertEqual(self.contents(), before)
        self.card({"notes.txt": "no card"}, {})
        with self.assertRaisesRegex(ValueError, "Select the root of a EdgeTX radio card"):
            self.install()
        with self.assertRaisesRegex(ValueError, "Invalid theme"):
            self.installer().remove("../../RFSUITE", None)

    def test_an_installation_of_the_suite_leaves_them_alone(self):
        self.card(dict(CARD, **SUITE_ON_CARD))
        self.install()
        before, data = self.contents(NEW), archive(SUITE)
        Installer(POLICIES, CardStore(self.root)).install(local_release("edgetx-suite", "local.zip", data), data)
        self.assertEqual(self.contents(NEW), before)

    def test_an_update_needs_no_room_for_what_it_replaces(self):
        self.card()
        self.install()
        with patch("themes.shutil.disk_usage", return_value=type("Usage", (), {"free": 4096})()), patch("themes.cluster_size", return_value=512):
            self.install(dict(TILES, version="1.2.0"))
        self.assertEqual(self.state()["record"]["version"], "1.2.0")

    def test_a_discard_of_the_suite_leaves_them_alone(self):
        self.card(dict(CARD, **SUITE_ON_CARD))
        self.install()
        before, data = self.contents(NEW), archive(SUITE)
        with patch.object(Installer, "apply", side_effect=Cut("cut")), self.assertRaises(Cut):
            Installer(POLICIES, CardStore(self.root)).install(local_release("edgetx-suite", "local.zip", data), data)
        Installer(POLICIES, CardStore(self.root)).cancel()
        self.assertFalse((self.root / "RFUPDATE").exists())
        self.assertEqual(self.contents(NEW), before)

    def test_the_package_writers_folder_is_not_touched(self):
        """Another updater may be writing through it, or have left something in it."""
        self.card(dict(CARD, **{"RFUPDATE/native-writes/tmpabc": "a file on its way"}))
        with patch.object(CardStore, "write", side_effect=AssertionError("its way goes through that folder")):
            self.install()
            self.remove()
        self.assertEqual(self.contents("RFUPDATE"), {"native-writes/tmpabc": b"a file on its way"})

    def test_not_for_another_suite_than_the_one_that_is_on_the_card_when_it_is_written(self):
        for name, files in (("another language", {LOCALE: 'local BAKED = "en"'}), ("another version", {"SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 1\nM.MINOR = 0\nM.PATCH = 0\n"}),
                            ("built from source", {"SCRIPTS/RFSUITE/core/build.txt": "0123456789abcdef-0.3.0-master-0123456789ab"})):
            with self.subTest(name):
                self.card(dict(CARD, **files))
                before = self.contents()
                with self.assertRaisesRegex(ValueError, "RFSuite on the card has changed"):
                    self.installer().install(INDEX, TILES, suite(), prepared(), None)
                self.assertEqual(self.contents(), before)
        self.card()
        self.install()
        (self.root / LOCALE).write_text('local BAKED = "en"')
        self.remove()
        self.assertFalse((self.root / NEW / "demo-tiles").exists(), "a removal does not ask for the suite")

    def test_beside_an_unfinished_theme_only_the_pilots_files_are_asked_about(self):
        old, files = [dict(file, path="old.lua") if file["path"] == "tiles.lua" else file for file in prepared(on=suite(language="en"))], prepared()
        for name in ("old.lua", "tiles.lua"):  # files of the old version still there, and some of the new one
            with self.subTest(name):
                self.card()
                self.install(dict(TILES, version="1.0.0"), suite(language="en"), old)
                (self.root / LOCALE).write_text(SUITE_ON_CARD[LOCALE])
                removed, written = CardStore.remove, themes.ThemeInstaller._write

                def remove(store, path):
                    if path.endswith(name):
                        raise Cut("cut")
                    removed(store, path)

                def write(installer, path, data):
                    if path.endswith(name):
                        raise Cut("cut")
                    written(installer, path, data)
                with patch.object(CardStore, "remove", remove), patch.object(themes.ThemeInstaller, "_write", write), self.assertRaises(Cut):
                    self.install(files=files)
                folder = self.root / NEW / "demo-tiles"
                self.assertIsNone(self.kind())
                (folder / "tiles.lua").write_bytes(b"")
                self.assertIsNone(self.kind(), "made and not filled")
                (folder / "._init.lua").write_text("left by macOS, on another computer")
                self.assertFalse((folder / "init.lua").exists())
                self.assertIsNone(self.kind(), "of a file that is gone for now")
                (folder / "empty.txt").write_bytes(b"")
                self.assertEqual(self.kind(), "changed", "an empty file of the pilot's")
                (folder / "empty.txt").unlink()
                (folder / "notes.txt").write_text("the pilot's")
                for work in (lambda: self.install(files=files), self.remove):
                    with self.assertRaisesRegex(ValueError, "folder has changed"):
                        work()
                self.assertEqual((folder / "notes.txt").read_text(), "the pilot's")
                self.install(files=files, agreed=self.question())
                on_card = self.contents(NEW + "/demo-tiles")
                self.assertNotIn("before", json.loads(on_card.pop("installed.json")))
                self.assertEqual(on_card, {file["path"]: file["data"] for file in files})

    def test_what_the_pilot_agreed_to_lose_is_not_asked_about_again_after_a_cut(self):
        def cut(theme):  # right after the record
            with patch.object(themes.ThemeInstaller, "_clear", side_effect=Cut("cut")), self.assertRaises(Cut):
                self.install(theme, agreed=self.question())
            return json.loads(self.contents(NEW + "/demo-tiles")["installed.json"])
        self.card(dict(CARD, **{NEW + "/demo-tiles/init.lua": "mine", NEW + "/demo-tiles/a.lua": "mine too"}))
        self.assertEqual([file["path"] for file in cut(TILES)["before"]], ["a.lua", "init.lua"])
        self.assertIsNone(self.kind())
        self.card()
        self.install()
        populate(self.root, {NEW + "/demo-tiles/tiles.lua": "changed"})
        for version in ("2.0.0", "3.0.0", "4.0.0"):
            record = cut(dict(TILES, version=version))
            self.assertEqual((record["version"], [file["path"] for file in record["before"]]), (version, ["tiles.lua"]), "repeated cuts do not add up")
            self.assertIsNone(self.kind())
        self.remove()
        self.assertFalse((self.root / NEW / "demo-tiles").exists())

    def test_a_yes_ends_when_the_reason_is_gone_and_an_unreadable_suite_is_none(self):
        self.card()
        self.install()
        file = self.root / NEW / "demo-tiles" / "preflight.lua"
        kept = file.read_bytes()
        file.write_text("changed")
        asked = self.question()
        file.write_bytes(kept)
        with self.assertRaisesRegex(ValueError, "folder has changed"):
            self.remove(asked)
        self.assertTrue(file.is_file())
        self.card(dict(CARD, **{NEW + "/demo-tiles/init.lua": "mine", NEW + "/demo-tiles/init.lua.crswap": "mine too"}))
        seen = self.question()
        (self.root / NEW / "demo-tiles" / "init.lua.crswap").write_text("changed since")
        with self.assertRaisesRegex(ValueError, "folder has changed"):
            self.install(agreed=seen)
        self.card()
        plain = CardStore.read

        def read(store, path):
            if path == LOCALE:
                raise OSError("bad sector")
            return plain(store, path)
        with patch.object(CardStore, "read", read), self.assertRaisesRegex(ValueError, "Not everything about RFSuite on the card could be read"):
            self.installer().install(INDEX, TILES, suite(language="en"), prepared(on=suite(language="en")), None)

    def test_a_yes_is_for_the_installation_the_pilot_was_shown(self):
        self.card()
        self.install(dict(TILES, version="1.0.0"))
        store = CardStore(self.root)
        with self.assertRaisesRegex(ValueError, "folder has changed"):
            themes.theme_question(store, "demo-tiles", None)  # there was none when the pilot looked
        first = self.state()["record"]
        asked = themes.theme_question(store, "demo-tiles", first)
        self.assertIsNone(asked[0], "nothing to warn of")
        self.install()  # by another updater, as whole as the one before
        before = self.contents()
        for work in (lambda: themes.theme_question(store, "demo-tiles", first), lambda: self.remove(asked), lambda: self.remove(None),
                     lambda: self.install(dict(TILES, version="2.0.0"), agreed=asked), lambda: self.install(agreed=None)):
            with self.assertRaisesRegex(ValueError, "folder has changed"):
                work()
        self.assertEqual(self.contents(), before)
        # It ends between any two reads of the question: refused at once, or the yes is not for the new one.
        now, record, plain = self.state()["record"], self.root / NEW / "demo-tiles" / "installed.json", CardStore.read
        ours, at = record.read_bytes(), 0
        while True:
            at, reads = at + 1, []

            def read(store, path):
                reads.append(path)
                if len(reads) == at:
                    record.write_bytes(ours.replace(b"1.1.0", b"9.9.9"))
                return plain(store, path)
            with patch.object(CardStore, "read", read):
                try:
                    agreed = themes.theme_question(store, "demo-tiles", now)
                except ValueError as error:
                    self.assertIn("folder has changed", str(error))
                    agreed = None
            if len(reads) < at:
                self.assertGreater(at, 3, "there was something in between")
                break
            with self.assertRaisesRegex(ValueError, "folder has changed"):
                self.remove(agreed)
            self.assertIn(b"9.9.9", record.read_bytes())
            record.write_bytes(ours)
        last = themes.theme_question(store, "demo-tiles", self.state()["record"])
        self.remove(last)
        with self.assertRaisesRegex(ValueError, "folder has changed"):
            self.install(agreed=last)  # it is gone meanwhile
        self.assertFalse((self.root / NEW / "demo-tiles").exists())

    def test_what_could_not_be_read_again_is_not_written(self):
        self.card()
        before, files = self.contents(), prepared()
        for wrong in (files + [dict(path="big.png", size=1024 * 1024, sha256=core.sha(bytes(1024 * 1024)), data=bytes(1024 * 1024))],
                      [file for file in files if file["path"] != "init.lua"]):
            with self.assertRaisesRegex(ValueError, "files are too many or too large"):
                self.install(files=wrong)
        self.assertEqual(self.contents(), before)

    def test_a_full_card(self):
        self.card()
        before = self.contents()
        with patch("themes.shutil.disk_usage", return_value=type("Usage", (), {"free": 1000})()), self.assertRaises(core.SpaceError):
            self.install()
        self.assertEqual(self.contents(), before)

    def test_cut_short_at_any_change_of_the_card(self):
        for start in (None, "widget.lua", "Widget.lua"):
            with self.subTest(start or "init.lua alone"):
                self.every_cut(start)

    def every_cut(self, start_file):
        def widget(data):  # which a dashboard also starts a theme with
            return [dict(path=start_file, size=len(data), sha256=core.sha(data), data=data)] if start_file else []
        files = widget(b"return new") + prepared()
        old = [dict(file, path="old.lua") if file["path"] == "tiles.lua" else file for file in prepared(on=suite(language="en"))] + widget(b"return old one")
        whole = [{file["path"]: file["data"] for file in files}, {file["path"]: file["data"] for file in old}]

        def start(installed):
            self.card()
            if installed:
                self.install(dict(TILES, version="1.0.0"), suite(language="en"), old)
                (self.root / LOCALE).write_text(SUITE_ON_CARD[LOCALE])

        def every_cut(installed, work, finish):
            cut = 0
            while True:
                start(installed)
                left = [cut]

                def before():
                    if not left[0]:
                        raise Cut("cut")
                    left[0] -= 1
                try:
                    with mac_card(self.root, before=before):
                        work()
                    self.assertGreater(cut, 10, "there was something to cut")
                    return
                except Cut:
                    pass
                on_card = {path: data for path, data in self.contents(NEW + "/demo-tiles").items() if path != "installed.json" and not path.rsplit("/", 1)[-1].startswith("._")
                           and not path.endswith(".crswap")}  # on its way to its place
                if "init.lua" in on_card:
                    self.assertIn(on_card, whole, f"whole or without init.lua, cut {cut}")
                elif start_file in on_card:
                    self.assertIn(on_card, [{path: data for path, data in files.items() if path != "init.lua"} for files in whole],
                                  f"widget.lua only with all the others, cut {cut}")
                found = self.state()
                self.assertTrue(found is None or found["record"], f"never taken for the pilot's own, cut {cut}")
                if found and "init.lua" not in on_card:
                    self.assertEqual(found["record"]["state"], "installing", f"cut {cut}")
                self.assertIsNone(self.kind(), f"cut {cut}")
                finish()
                cut += 1

        def again():
            self.install(files=files)
            on_card = self.contents(NEW + "/demo-tiles")
            self.assertEqual(json.loads(on_card.pop("installed.json"))["state"], "installed")
            self.assertEqual(on_card, whole[0])

        def gone():
            self.remove()
            # Cut between the record and its folder: an empty folder, which neither RFSuite nor the updater takes for a theme.
            self.assertFalse([path for path in self.contents(NEW + "/demo-tiles") if not path.startswith("._")])
            self.assertIsNone(self.state())
        for installed in (False, True):
            every_cut(installed, lambda: self.install(files=files), again)
        every_cut(True, self.remove, gone)


class Then(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.fromisoformat(INDEX["generatedAt"].replace("Z", "+00:00"))


class Panel(Window):
    """`asked`: every address the app asked for."""
    def setUp(self):
        self.asked = []

        def ask(url, limit, timeout=20):
            self.asked.append(url)
            return self.answer(url, limit)
        self.answer = published
        patcher = patch.object(themes, "fetch", ask)
        patcher.start()
        self.addCleanup(patcher.stop)
        # The day of the fixture's list, or it would be an old one.
        clock = patch("theme_panel.datetime", Then)
        clock.start()
        self.addCleanup(clock.stop)
        # Development builds are looked up with test versions; that is not what is tested here.
        development = patch("app.App.discover_development")
        development.start()
        self.addCleanup(development.stop)
        self.polling = False
        super().setUp()

    def tearDown(self):
        if hasattr(self, "root"):
            # No thread of this test asks for anything in the next one.
            self.settle(lambda: not self.app.themes.loading and not self.app.themes.waiting)
            for event in self.root.tk.splitlist(self.root.tk.call("after", "info")):
                self.root.after_cancel(event)
        super().tearDown()

    def settle(self, until, seconds=60):
        """Runs the window's events until `until` holds."""
        if not self.polling:
            self.app.poll()
            self.polling = True
        end = time.monotonic() + seconds
        while not until():
            self.assertLess(time.monotonic(), end, "nothing came of it")
            if not self.root.tk.dooneevent(DONT_WAIT):  # not update(), which may not end while the window arranges itself
                time.sleep(0.01)

    def words(self, widget=None):
        widget = widget or self.app.themes.panel
        found = []
        for child in widget.winfo_children():
            if isinstance(child, (tk.ttk.Label, tk.ttk.Button)) and str(child["text"]):
                found.append(str(child["text"]))
            found += self.words(child)
        return found

    def turn_on(self):
        self.app.themes.unfold(True)
        self.app.themes.toggle.invoke()

    def card(self, files):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        populate(Path(directory.name), files)
        return directory.name

    @staticmethod
    def widgets(widget, kind):
        for child in widget.winfo_children():
            if isinstance(child, kind):
                yield child
            yield from Panel.widgets(child, kind)

    def rows(self):
        """The themes on the card, as they stand below the packages: name, version, what is beside them."""
        return [self.words(row) for row in self.app.themes.panel.winfo_children() if isinstance(row, tk.Frame) and row.winfo_children()
                and len(self.words(row)) == 3]

    def page(self):
        """The open page of the window of the themes, None without one."""
        dialog = self.app.themes.dialog
        return dialog.pages[-1][0] if dialog else None

    def click(self, widget, name):
        """A press on the row that begins with that name."""
        label = next(label for label in self.widgets(widget, tk.ttk.Label) if str(label["text"]) == name)
        label.event_generate("<ButtonRelease-1>")

    def press(self, text, theme):
        """The button of that text in the details of that theme, by way of the list."""
        if not self.app.themes.dialog:
            self.app.themes.choose()
            self.click(self.page(), theme)
        next(button for button in self.widgets(self.page(), tk.ttk.Button) if str(button["text"]) == text).invoke()

    def tables(self):
        """The details of a theme: what is said in pairs, first what is new and then the facts."""
        found = []
        for grid in self.widgets(self.page(), tk.ttk.Frame):
            if grid.grid_size()[0] == 2:
                cells = [self.words(cell) or [str(cell["text"])] for cell in reversed(grid.grid_slaves())]
                found.append({name[0]: value for name, value in zip(cells[::2], cells[1::2])})
        return found

    def facts(self):
        return self.tables()[-1]

    def buttons(self):
        return [str(button["text"]) for button in self.app.themes.dialog.buttons]

    def installed(self, path, *names, version=None):
        for name in names:
            store = CardStore(path)
            themes.ThemeInstaller(POLICIES, store).install(INDEX, dict(THEMES[name], version=version or THEMES[name]["version"]), suite(), prepared(THEMES[name]), themes.theme_question(store, name))

    def test_off_there_is_nothing_of_it(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        looked = []
        with patch("theme_panel.installed_themes", side_effect=lambda store: looked.append(store) or {}):
            for include_test in (False, True):
                self.app.include_test.set(include_test)
                self.app.toggle_test()
                self.app.select_card(path)
                self.app.inspect()
                self.assertEqual(self.words(self.app.themes.fold), ["▸ Experimental"], "a closed fold")
                self.assertIs(self.app.page_layout.master.pack_slaves()[-1], self.app.themes.fold, "at the end of the page")
                self.assertFalse(self.app.themes.toggle.winfo_manager())
                self.assertFalse(self.app.themes.panel.winfo_manager())
                self.assertEqual(self.app.themes.panel.winfo_children(), [])
                self.assertIsNone(self.app.themes.dialog)
            self.app.choose_tab("Ethos")
            self.assertFalse(self.app.themes.fold.winfo_manager(), "nothing of it on the Ethos tab")
            self.app.choose_tab("EdgeTX")
            self.app.themes.fold_button.invoke()
            self.assertTrue(self.app.themes.toggle.winfo_manager())
            self.assertEqual((str(self.app.themes.toggle["text"]), self.app.themes.ticked.get()), ("Dashboard themes (preview)", False), "opened, it holds the tick, off")
        self.assertEqual((self.asked, looked), ([], []), "no request, no look at the card")
        self.assertIsNone(i18n.setting("themes"))
        self.assertNotIn("theme", self.log().lower())

    def test_the_list_and_the_details(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.turn_on()
        self.assertTrue(i18n.setting("themes"))
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.words(), ["Dashboard themes (preview)", "The updater has not installed a theme on this card yet.", "Choose themes"], "nothing else, and not the pilot's own")
        next(self.widgets(self.app.themes.panel, tk.ttk.Button)).invoke()
        listed = self.page()
        self.assertEqual(self.words(listed), ["Close", "Choose themes", "Demo Gauge", "Example", "›", "Not compatible", "Demo Later", "Example", "›", "Demo Tiles", "Example", "›"])
        marks = [label.master.master.master for label in self.widgets(listed, tk.Label) if str(label["text"]) == "Rotorflight"]
        self.assertEqual([self.words(row)[0] for row in marks], ["Demo Tiles"], "only the maintained one has the mark")
        self.settle(lambda: not self.app.themes.waiting)
        self.assertFalse([url for url in self.asked if "inflight" in url], "one picture of each, the others are not loaded yet")
        self.click(listed, "Demo Tiles")
        self.assertEqual(self.facts(), {"Publisher": ["Example"], "Version": ["1.1.0"], "Tested with": ["0.3.0 (snapshot)"], "Screens": ["800x480, 480x320, 480x272"], "Size": [f"{-(-TILES['size'] // 1024)} KB"]})
        words = self.words(self.page())
        self.assertEqual(words[:3], ["Close", "‹ Back", "Demo Tiles"])
        self.assertEqual(words[words.index(TILES["about"]) + 1], "What is new")
        self.assertEqual(self.tables()[0], {change["version"]: [change["text"]] for change in TILES["changes"][:3]}, "as they stand, whatever is in them")
        self.assertTrue({"before the flight", "in flight", "after the flight"} < set(words))
        self.assertEqual(self.buttons(), ["Install"])
        self.settle(lambda: not self.app.themes.waiting)
        self.assertEqual(sum(1 for label in self.widgets(self.page(), tk.Label) if str(label["image"]) and str(label["background"]) == "#000000"), 3)
        for name, notes, buttons in (("Demo Gauge", "Not tested with 0.3.0 (snapshot)   |   Partly English", ["Install"]), ("Demo Later", "Not compatible: needs a newer RFSuite than 0.3.0 (snapshot)", [])):
            self.app.themes.dialog.back()
            self.assertIs(self.page(), listed, "the way back leads to the list as it was")
            self.click(listed, name)
            self.assertIn(notes, self.words(self.page()))
            self.assertEqual(len(self.tables()), 2 if name == "Demo Gauge" else 1, "nothing about what is new in a theme that does not say it")
            self.assertEqual(self.buttons(), buttons)
        self.assertTrue(self.app.themes.dialog.window.bind("<Escape>"))  # a key would need the focus, which a hidden window has not
        for left in (listed, None):
            self.app.themes.dialog.back()
            self.assertIs(self.page(), left, "the details close first, then the list")
        self.press("Close", "Demo Tiles")
        self.assertIsNone(self.app.themes.dialog)

    def test_the_way_back_leads_to_the_same_place(self):
        many = [dict(TILES, id=f"demo-more-{at}", name=f"More {at}") for at in range(40)]
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=many)).encode() if url.endswith("themes.json") else published(url.replace(url.split("/")[-3], "demo-tiles"), limit)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.root.deiconify()  # the window of the themes is arranged only beside one that is there
        self.app.themes.choose()
        listed = self.page()
        canvas = next(self.widgets(listed, tk.Canvas))
        self.settle(lambda: canvas.bbox("all") and canvas.bbox("all")[3] > 1000 and canvas.winfo_height() > 100 and canvas.yview()[1] < 1)
        canvas.yview_moveto(0.6)
        place = canvas.yview()
        rows = {self.words(row)[0]: row for row in self.widgets(listed, tk.Frame) if str(row.cget("takefocus")) == "1"}
        self.click(listed, "More 30")
        self.settle(lambda: self.page().winfo_height() > 100 and not listed.winfo_viewable())
        rows["More 0"].event_generate("<FocusIn>")  # it can come as late as this
        self.assertEqual(canvas.yview(), place, "nothing scrolls while it is covered")
        self.app.themes.dialog.back()
        self.settle(lambda: canvas.winfo_viewable() and next(self.widgets(canvas, tk.Frame)).winfo_viewable())
        self.assertEqual(canvas.yview(), place)
        self.assertGreater(place[0], 0.5)
        # By the keyboard: a row out of sight that gets the focus is scrolled to, whole.
        for name in ("More 0", "More 39", "More 20"):
            rows[name].event_generate("<FocusIn>")
            top = canvas.winfo_rooty()
            self.settle(lambda: top <= rows[name].winfo_rooty() and rows[name].winfo_rooty() + rows[name].winfo_height() <= top + canvas.winfo_height(), 10)

    def test_the_installation_and_the_removal(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        with patch("tkinter.messagebox.askyesno", return_value=False):
            self.press("Install", "Demo Tiles")
        self.assertFalse(self.app.busy)
        self.assertEqual(self.buttons(), ["Install"], "a no leaves the details open")
        with patch("tkinter.messagebox.askyesno", return_value=True) as question:
            self.press("Install", "Demo Tiles")
            self.assertIsNone(self.app.themes.dialog, "after a yes the progress and Cancel are in sight")
            self.settle(lambda: not self.app.busy)
            self.assertIn("Install the theme Demo Tiles 1.1.0", question.call_args.args[1])
            self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0", "Up to date"]])
            self.assertIn("1 on the card", self.words())
            self.assertIn("Theme Demo Tiles 1.1.0 installed.", self.log())
            held = []
            self.click(self.app.themes.panel, "Demo Tiles")
            self.assertEqual(self.words(self.page())[:2], ["Close", "Demo Tiles"], "no way back to a list that was not open")
            with patch("app.awake", side_effect=lambda refused: held.append("removal") or contextlib.nullcontext()):
                self.press("Remove", "Demo Tiles")
            self.settle(lambda: not self.app.busy)
        self.assertEqual((self.rows(), held), ([], ["removal"]), "the computer is kept awake for it too")

    def test_updates(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", version="1.0.0")
        self.installed(path, "demo-gauge")
        self.app.select_card(path)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [["Demo Tiles", "1.0.0 → 1.1.0", "Update"], ["Demo Gauge", "0.9.2", "Up to date"]], "those with an update first")
        self.assertNotIn("Update all", self.words())
        self.installed(path, "demo-gauge", version="0.9.0")
        (Path(path) / NEW / "demo-tiles" / "extra.lua").write_text("added by hand")  # the second of the two: its answer is its own
        self.app.inspect()
        self.assertIn("Update all", self.words())
        real = themes.ThemeInstaller._write

        def full(installer, name, data):
            if name.endswith("tiles.lua"):
                raise OSError("no room for tiles.lua")
            real(installer, name, data)
        everything = next(button for button in self.app.themes.buttons if str(button["text"]) == "Update all")
        with patch("tkinter.messagebox.askyesno", return_value=False) as question:
            everything.invoke()
        self.assertEqual(question.call_args.args[1], "Files of the theme Demo Tiles on the card were changed, added or deleted by hand. These changes will be lost.\n\n"
                         f"Update 2 themes on {self.app.store.root}? Keep the card connected.\n\nDemo Gauge 0.9.0 → 0.9.2\nDemo Tiles 1.0.0 → 1.1.0")
        self.assertEqual((question.call_count, len(self.rows())), (1, 2))
        with patch("tkinter.messagebox.askyesno", return_value=True), patch.object(themes.ThemeInstaller, "_write", full):
            everything.invoke()
            self.settle(lambda: not self.app.busy)
        self.assertIn("no room for tiles.lua", self.log())
        self.assertEqual(self.rows(), [["Demo Gauge", "0.9.2", "Up to date"], ["Demo Tiles", "1.1.0", "Not finished"]], "the one before the failure is updated")
        for name in ("demo-gauge", "demo-tiles"):
            self.installed_again(path, name)
        self.app.inspect()
        with patch("tkinter.messagebox.askyesno", return_value=True):
            next(button for button in self.app.themes.buttons if str(button["text"]) == "Update all").invoke()
            self.settle(lambda: not self.app.busy)
        self.assertEqual((self.app.status.get(), self.rows()), ("2 themes updated.", [["Demo Gauge", "0.9.2", "Up to date"], ["Demo Tiles", "1.1.0", "Up to date"]]))

    def test_the_pilots_own_under_the_name_of_one_in_the_list(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD, **{NEW + "/demo-gauge/init.lua": "the pilot's own gauge"})))
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [], "the updater did not install it")
        self.app.themes.choose()
        self.assertIn("Your own theme", self.words(self.page()))
        self.click(self.page(), "Demo Gauge")
        self.assertIn("Your own theme in the folder demo-gauge   |   Not tested with 0.3.0 (snapshot)   |   Partly English", self.words(self.page()))
        self.assertEqual(self.buttons(), ["Install"], "it is not offered for removal")

    def test_an_update_of_the_language_alone(self):
        path = self.card({**CARD, **SUITE_ON_CARD, LOCALE: 'local BAKED = "en"'})
        themes.ThemeInstaller(POLICIES, CardStore(path)).install(INDEX, TILES, suite(language="en"), prepared(on=suite(language="en")), None)
        (Path(path) / LOCALE).write_text(SUITE_ON_CARD[LOCALE])
        self.app.select_card(path)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0", "Update"]])
        self.click(self.app.themes.panel, "Demo Tiles")
        self.assertIn("RFSuite has another language now", self.words(self.page()))

    def test_cancel_at_the_last_moment(self):
        """Pressed when everything is there and nothing is written: it holds, or it is no longer offered."""
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.app.select_card(path)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)

        commit = self.app.themes.commit

        def last(*args):
            time.sleep(0.5)  # a worker that did not wait would be writing by now
            self.app.stop_action()
            commit(*args)
        with patch("tkinter.messagebox.askyesno", return_value=True), patch.object(self.app.themes, "commit", last):
            self.press("Install", "Demo Tiles")
            self.settle(lambda: not self.app.busy)
        self.assertFalse((Path(path) / NEW / "demo-tiles").exists())
        self.assertIn("Cancelled", self.log())

    def test_the_window_goes_with_what_it_shows(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        for what in (self.app.themes.reload, self.app.inspect, lambda: self.app.choose_tab("Ethos")):
            self.app.themes.choose()
            self.click(self.page(), "Demo Tiles")
            window = self.app.themes.dialog.window
            what()
            self.assertIsNone(self.app.themes.dialog)
            self.assertFalse(window.winfo_exists())
            self.settle(lambda: self.app.themes.index is not None)

    def test_pictures_come_a_few_at_a_time_and_late(self):
        many = [dict(TILES, id=f"demo-more-{at}", name=f"More {at}") for at in range(12)]
        held, at_once, most = threading.Event(), [], []

        def slow(url, limit):
            if url.endswith("themes.json"):
                return json.dumps(dict(INDEX, themes=many)).encode()
            at_once.append(url)
            most.append(len(at_once))
            held.wait(60)
            at_once.remove(url)
            if "demo-more-3/" in url:
                raise HTTPError(url, 404, "Not Found", None, None)
            return published(url.replace(url.split("/")[-3], "demo-tiles"), limit)
        self.answer = slow
        self.addCleanup(held.set)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.app.themes.choose()
        self.settle(lambda: len(at_once) == 4)
        self.app.themes.close()
        limit = self.app.themes.loads
        self.app.language.set("Deutsch")
        self.app.change_language()  # the window is built anew while they are under way
        self.assertIs(self.app.themes.loads, limit)
        self.app.themes.choose()
        self.click(self.page(), "More 7")
        self.app.themes.dialog.back()
        held.set()
        self.settle(lambda: not self.app.themes.waiting)
        self.assertEqual(max(most), 4)
        shown = [label for label in self.widgets(self.page(), tk.Label) if str(label["background"]) == "#000000"]
        self.assertEqual((len(shown), [at for at, label in enumerate(shown) if not str(label["image"])]), (12, [3]), "all there but the one that could not be loaded")

    def test_switched_off_before_the_first_request(self):
        later = []
        with patch("theme_panel.threading.Thread", side_effect=lambda target, daemon: type("Thread", (), {"start": lambda _self: later.append(target)})()):
            self.turn_on()
            self.app.themes.toggle.invoke()
        later[0]()  # the thread gets its turn only now
        self.settle(lambda: not self.app.themes.loading)
        self.assertEqual((self.asked, self.app.themes.failure), ([], ""))

    def test_switched_off_nothing_more_is_asked_for(self):
        held, on_its_way = threading.Event(), threading.Event()
        self.addCleanup(held.set)

        def answer(url, limit):
            on_its_way.set()
            held.wait(60)
            raise ConnectionResetError("lost")
        self.answer = answer
        with patch("core.RETRY_PAUSES", (0, 0)):
            self.turn_on()
            self.settle(on_its_way.is_set)
            self.app.themes.toggle.invoke()
            held.set()
            self.settle(lambda: not self.app.themes.loading)
            self.assertEqual((len(self.asked), self.app.themes.failure), (1, ""), "the list is not tried again")
        many = [dict(TILES, id=f"demo-more-{at}", name=f"More {at}") for at in range(12)]
        held.clear()
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=many)).encode() if url.endswith("themes.json") else held.wait(60) and published(url.replace(url.split("/")[-3], "demo-tiles"), limit)
        self.app.themes.toggle.invoke()
        self.settle(lambda: self.app.themes.index is not None)
        asked = len(self.asked)
        self.app.themes.choose()
        self.settle(lambda: len(self.asked) == asked + 4)
        self.app.themes.close()
        self.app.themes.toggle.invoke()
        held.set()
        self.settle(lambda: not self.app.themes.waiting)
        self.assertEqual(len(self.asked), asked + 4, "nor the pictures that waited for their turn")
        self.app.themes.toggle.invoke()
        self.settle(lambda: self.app.themes.index is not None)
        self.app.themes.choose()
        self.settle(lambda: not self.app.themes.waiting)
        self.assertTrue(all(self.app.themes.pictures.values()), "on again, they come")

    def under_way(self, during, answer):
        """The connection is lost while the list is asked for; `during` happens before the app hears of it."""
        held, started = threading.Event(), threading.Event()
        self.addCleanup(held.set)

        def lost(url, limit):
            started.set()
            held.wait(60)
            raise ConnectionResetError("lost")
        self.answer = lost
        with patch("core.RETRY_PAUSES", (0,)):
            self.turn_on()
            self.settle(started.is_set)
            during()
            self.answer = answer
            held.set()
            while self.app.themes.loading and not any(event == "call" for event, _ in list(self.app.events.queue)):
                time.sleep(0.01)  # with these pauses it is over at once

    def test_a_change_of_language_does_not_ask_again(self):
        def german():
            self.app.language.set("Deutsch")
            self.app.change_language()
        self.under_way(german, published)
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(len(self.asked), 2, "the one that was lost and its second try")
        self.assertIn("Themes auswählen", self.words())
        self.app.themes.index, self.app.themes.failure = None, "lost"
        self.app.language.set("English")
        self.app.change_language()
        self.assertEqual((self.app.themes.failure, self.app.themes.loading), ("lost", False), "nor after a failure: the pilot does")

    def test_off_and_on_again_before_the_end_is_heard_of(self):
        self.under_way(lambda: self.app.themes.toggle.invoke(), published)
        self.app.themes.toggle.invoke()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.app.themes.failure, "")

    def installed_again(self, path, name):
        """An older version of it, whatever is there."""
        store = CardStore(path)
        themes.ThemeInstaller(POLICIES, store).install(INDEX, dict(THEMES[name], version="0.0.1"), suite(), prepared(THEMES[name]), themes.theme_question(store, name))

    def test_one_that_is_no_longer_offered(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles")
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[THEMES["demo-gauge"]])).encode()
        self.app.select_card(path)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0", "No longer offered"]])
        self.click(self.app.themes.panel, "Demo Tiles")
        self.assertEqual((self.facts(), self.buttons()), ({"Version": ["1.1.0"]}, ["Remove"]))
        record = Path(path) / NEW / "demo-tiles" / "installed.json"
        record.write_text(record.read_text().replace('"installed"', '"installing"'))
        self.app.inspect()
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0", "Not finished"]])
        self.click(self.app.themes.panel, "Demo Tiles")
        self.assertIn("Not finished   |   No longer offered", self.words(self.page()), "and nothing of an installation that is not offered")

    def test_an_unfinished_theme_is_named(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        real, writes = themes.ThemeInstaller._write, []

        def cut(installer, name, data):
            writes.append(name)
            if len(writes) == 3:
                raise Cut("cut")
            real(installer, name, data)
        with patch.object(themes.ThemeInstaller, "_write", cut), self.assertRaises(Cut):
            themes.ThemeInstaller(POLICIES, CardStore(path)).install(INDEX, TILES, suite(), prepared(), None)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.app.select_card(path)
        self.assertIn("The theme Demo Tiles is not finished.", self.log())
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0", "Not finished"]])
        self.click(self.app.themes.panel, "Demo Tiles")
        self.assertIn("Not finished: install it again", self.words(self.page()))
        self.assertEqual(self.buttons(), ["Install", "Remove"])

    def test_without_a_list(self):
        def refuse(url, limit):
            raise HTTPError(url, 404, "Not Found", None, None)
        self.answer = refuse
        self.turn_on()
        self.settle(lambda: self.app.themes.failure)
        self.assertTrue(any(word.startswith("The list of themes could not be loaded") for word in self.words()))
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[], generatedAt="2026-01-02T12:00:00Z")).encode()
        next(button for button in self.app.themes.buttons).invoke()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertIn("There are no themes to install yet.", self.words())
        self.assertIn("This list is from 2026-01-02. Newer themes may be missing.", self.words())

    def test_beside_a_suite_that_cannot_be_read_whole_a_theme_is_only_removed(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", version="1.0.0")
        plain = CardStore.read

        def read(store, name):
            if name == LOCALE:
                raise OSError("bad sector")
            return plain(store, name)
        with patch.object(CardStore, "read", read):
            self.app.select_card(path)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [["Demo Tiles", "1.0.0", "Installed"]], "no update is offered")
        self.assertTrue(any(word.startswith("Not everything about RFSuite on the card could be read") for word in self.words()))
        self.click(self.app.themes.panel, "Demo Tiles")
        self.assertEqual(self.buttons(), ["Remove"])
        self.app.themes.close()
        self.app.themes.choose()
        self.click(self.page(), "Demo Gauge")
        self.assertNotIn("Install", self.buttons())

    def test_an_installation_the_pilot_has_not_seen_is_not_removed(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles")
        self.app.select_card(path)
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.click(self.app.themes.panel, "Demo Tiles")
        self.installed(path, "demo-tiles", version="9.9.9")  # by another updater
        with patch("tkinter.messagebox.showerror") as said, patch("tkinter.messagebox.askyesno") as asked:
            self.press("Remove", "Demo Tiles")
        asked.assert_not_called()
        self.assertIn("folder has changed", said.call_args.args[1])
        self.assertEqual(self.rows(), [["Demo Tiles", "9.9.9", "Up to date"]], "it is shown now")

    def test_without_a_list_a_theme_can_still_be_removed(self):
        def refuse(url, limit):
            raise HTTPError(url, 404, "Not Found", None, None)
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", "demo-gauge")
        record = Path(path) / NEW / "demo-gauge" / "installed.json"
        record.write_text(record.read_text().replace('"installed"', '"installing"'))
        self.answer = refuse
        self.app.select_card(path)
        self.turn_on()
        self.settle(lambda: self.app.themes.failure)
        self.assertEqual(sorted(self.rows()), [["Demo Gauge", "0.9.2", "Not finished"], ["Demo Tiles", "1.1.0", "Installed"]])
        self.assertEqual([str(button["text"]) for button in self.app.themes.buttons], ["Try again"], "nothing to choose from")
        for name in ("Demo Tiles", "Demo Gauge"):
            self.click(self.app.themes.panel, name)
            self.assertNotIn("No longer offered", " ".join(self.words(self.page())), "nobody knows that")
            self.assertEqual((list(self.facts()), self.buttons()), (["Version"], ["Remove"]))
            with patch("tkinter.messagebox.askyesno", return_value=True):
                self.press("Remove", name)
                self.settle(lambda: not self.app.busy)
        self.assertEqual(self.rows(), [])
        self.assertFalse((Path(path) / NEW / "demo-tiles").exists())

    def test_the_switch_and_the_card_after_a_failure(self):
        with patch("theme_panel.i18n.store_setting", side_effect=lambda *_: None):  # settings that cannot be written
            self.turn_on()
            self.settle(lambda: self.app.themes.index is not None)
            self.app.language.set("Deutsch")
            self.app.change_language()
            self.assertTrue(self.app.themes.on(), "a change of language does not go back to what is stored")
        with patch("theme_panel.installed_themes", side_effect=OSError("bad sector")):
            self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.assertTrue(self.app.themes.unreadable)
        self.app.themes.reload()
        self.assertEqual((self.app.themes.unreadable, self.app.themes.installed is not None), ("", True), "read again with the list")

    def test_no_line_is_cut_off(self):
        longest = dict(TILES, name="W" * 24, version="123456.123456.123456", description="W" * 20 + " w" * 50, maintainers=["A-Name-As-Long-As-They-Can-Be-On-GitHub1", "Another-Example"], tested=["snapshot/0.2.1", "snapshot/0.2.0", "snapshot/0.1.9", "snapshot/0.1.8", "snapshot/0.1.7", "snapshot/0.1.6"],
                       about="W" * 60 + " w" * 270, changes=[dict(version="123456.123456.123456", text="W" * 40 + " w" * 80), dict(version="1.0.0", text="Older.")])
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[longest, THEMES["demo-gauge"]])).encode() if url.endswith("themes.json") else published(url, limit)
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", version="123456.123456.123455")
        self.installed(path, "demo-gauge", version="0.9.0")
        self.app.select_card(path)
        self.turn_on()
        self.root.deiconify()

        def whole(widget, names, where):
            """Every line of it is in the window with all its text, once the window has arranged itself."""
            end, cut = time.monotonic() + 60, ["not looked yet"]
            # Not update(): on a busy computer the window is still arranging itself, and that would wait for its end.
            while cut and time.monotonic() < end:
                if not self.root.tk.dooneevent(DONT_WAIT):
                    time.sleep(0.01)
                    edge = widget.winfo_rootx() + widget.winfo_width()
                    found = [label for kind in (tk.ttk.Label, tk.Label, tk.ttk.Button) for label in self.widgets(widget, kind) if str(label["text"])]
                    cut = [str(label["text"]) for label in found if label.winfo_reqwidth() > label.winfo_width() + 1 or label.winfo_rootx() + label.winfo_width() > edge]
            self.assertEqual(cut, [], where)
            self.assertTrue(names <= set(self.words(widget)), where)
        for code, texts in (("en", ("Choose themes", "Update all", "Publisher")), ("de", ("Themes auswählen", "Alle aktualisieren", "Herausgeber"))):
            self.app.language.set(i18n.languages[code])
            self.app.change_language()
            self.settle(lambda: self.app.themes.index is not None)
            for size in ("900x700", "1100x880", "1400x900"):
                self.root.geometry(size)
                whole(self.app.themes.panel, {longest["name"], "123456.123456.123455 → 123456.123456.123456", *texts[:2]}, f"{code}, {size}")
            self.app.themes.choose()
            whole(self.page(), {texts[0], longest["name"], "Update"}, f"{code}, the list")
            self.click(self.page(), longest["name"])
            whole(self.page(), {texts[2], longest["name"], longest["about"], longest["changes"][0]["text"], i18n.t("themes.newSince", version="123456.123456.123455")}, f"{code}, the details")
            self.assertNotIn("Older.", self.words(self.page()))
            line = next(label for label in self.widgets(self.page(), tk.ttk.Label) if str(label["text"]) == longest["description"])
            before = int(str(line["wraplength"]))
            self.app.themes.dialog.window.geometry("900x620")
            self.settle(lambda: int(str(line["wraplength"])) > max(800, before))  # a wider window, longer lines
            self.app.themes.dialog.close()

    def test_themes_that_cannot_be_read(self):
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        with patch("theme_panel.installed_themes", side_effect=OSError("bad sector")):
            self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.assertIn("The themes on the card could not be read: bad sector", self.words())
        self.app.themes.choose()
        self.click(self.page(), "Demo Tiles")
        self.assertIn("The themes on the card could not be read: bad sector", self.words(self.page()))
        self.assertEqual(self.buttons(), [])
        self.app.inspect()
        self.assertIsNone(self.app.themes.dialog, "it shows what no longer holds")
        self.app.themes.choose()
        self.click(self.page(), "Demo Tiles")
        self.assertEqual(self.buttons(), ["Install"], "read again, it is offered")

    def test_the_list_is_asked_for_again(self):
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[])).encode()
        with patch.object(self.app.catalog, "refresh", return_value=[]):
            self.app.refresh()
            self.settle(lambda: not self.app.busy and self.app.themes.index is not None)
        self.assertIn("There are no themes to install yet.", self.words())
        self.app.themes.ticked.set(False)
        self.app.themes.switched()
        asked = len(self.asked)
        with patch.object(self.app.catalog, "refresh", return_value=[]):
            self.app.refresh()
            self.settle(lambda: not self.app.busy)
        self.assertEqual(len(self.asked), asked, "not while they are switched off")

    def test_an_old_card_is_told_why(self):
        self.turn_on()
        self.settle(lambda: self.app.themes.index is not None)

        def told(line):
            self.assertIn(line, self.words())
            self.app.themes.choose()
            self.click(self.page(), "Demo Tiles")
            self.assertIn(line, self.words(self.page()), "in the details too, where the button would be")
            self.assertNotIn("Install", self.buttons())
            self.app.themes.dialog.close()
        told("Choose the radio card first to install a theme.")
        self.app.select_card(self.card(CARD))
        told("RFSuite for EdgeTX is not on the card. Install it first, then a theme.")
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", version="1.0.0")
        (Path(path) / "SCRIPTS/RFSUITE/core/build.txt").write_text("0123456789abcdef-0.3.0-master-0123456789ab")
        self.app.select_card(path)
        told("RFSuite 0.3.0-master-0123456789ab on the card is not a published version. Themes can only be installed with a published one.")
        self.assertEqual(self.rows(), [["Demo Tiles", "1.0.0", "Installed"]], "not \"Up to date\": nobody has looked for an update")


if __name__ == "__main__":
    unittest.main()
