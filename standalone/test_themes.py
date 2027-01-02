"""The dashboard themes in the desktop app: the cases shared with the web page (test/theme-cases.json), the writer
cut short at every change of the card, and the panel, of which nothing is there until the pilot asks for it."""
import contextlib
import copy
from datetime import datetime
import json
from pathlib import Path
import shutil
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
from core import Cancelled, CardStore, Catalogue, Installer, local_release
from mac_card import mac_card
from self_test import CATALOGUE, ETHOS, SUITE, archive, populate
from test_system_tabs import Window

FIXTURE = Path(__file__).resolve().parents[1] / "test" / "themes"
RAW = (FIXTURE / "themes.json").read_bytes()
INDEX = themes.validate_index(json.loads(RAW))
CASES = json.loads((FIXTURE.parent / "theme-cases.json").read_text(encoding="utf-8"))
THEMES = {theme["id"]: theme for theme in INDEX["themes"]}
TILES = THEMES["demo-tiles"]
POLICIES = Catalogue(CATALOGUE).policies
EDGETX = themes.SYSTEMS["EdgeTX"]
CARD = {"RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n", "MODELS/model.yml": "pilot model",
        "SCRIPTS/RFSUITE/user/preferences.lua": "pilot settings", "SCRIPTS/RFSUITE/user/dashboard/mine/init.lua": "the pilot's own theme"}
SUITE_ON_CARD = {"SCRIPTS/TOOLS/rfsuite.lua": "/SCRIPTS/RFSUITE/core", "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 0\n",
                 "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "de"'}
LOCALE = "SCRIPTS/RFSUITE/core/lib/system_locale.lua"
NEW, OLD = "SCRIPTS/RFSUITE/user/dashboard", "SCRIPTS/TOOLS/rfsuite.user/dashboard"


def suite(tag="snapshot/0.3.0", language="de"):
    return dict(next(entry for entry in INDEX["suites"] if entry["tag"] == tag), language=language)


def published(url, limit, timeout=20):
    """What the page build publishes, from the fixture themes; the same for both suites."""
    path = url.removeprefix(themes.ADDRESS)
    if path in ("themes.json", "themes-ethos.json"):
        return RAW
    folder, commit, theme, rest = path.split("/", 3)
    assert commit == INDEX["commit"] and folder in ("themes", "themes-ethos")
    return (FIXTURE / "repository" / "themes" / theme / rest).read_bytes()


def prepared(theme=TILES, on=None):
    with patch.object(themes, "fetch", published):
        return themes.prepare_theme(EDGETX, INDEX, theme, on or suite())


class Cut(OSError):
    """The card is gone in the middle of the work."""


class Shared(unittest.TestCase):
    def test_the_suite_on_the_card(self):
        for case in CASES["releases"]:
            with self.subTest(case["name"]):
                found = case["installed"] and (case["installed"]["version"], case["installed"]["language"])
                self.assertEqual(themes.suite_release(INDEX, found, (case["installed"] or {}).get("uncertain", False), (case["installed"] or {}).get("contract", 0)), case["suite"])

    def test_the_files_on_the_card(self):
        for system, given in ((EDGETX, CASES), (themes.SYSTEMS["Ethos"], CASES["ethos"])):
            for case in given["cards"]:
                with self.subTest(case["name"], system=system.name), tempfile.TemporaryDirectory() as directory:
                    populate(Path(directory), dict(given["card"], **case["files"]))
                    store = CardStore(directory)
                    info = core.recognise(store)
                    self.assertEqual(themes.suite_release(INDEX, themes.suite_on_card(system, store, info), themes.suite_uncertain(system, info), info["contracts"].get(system.package, 0)), case["suite"])

    def test_a_row(self):
        for case in CASES["offers"]:
            with self.subTest(case["name"]):
                theme = case["theme"] and dict(THEMES[case["theme"]], **case.get("change", {}))
                installed = case["installed"] and dict(folder="x", record=None if case["installed"] == "own" else case["installed"])
                self.assertEqual(themes.theme_offer(INDEX, theme, case["suite"] and dict(suite(*case["suite"]), **case.get("suiteChange", {})), installed), case["offer"])

    def test_where_the_texts_come_from(self):
        for case in CASES["serving"]:
            with self.subTest(case["name"]):
                releases = [dict(zip(("tag", "contract", "contractFrom"), entry)) for entry in case["suites"]]
                texts = {tag: dict(texts=dict(en={"from": tag}), partly=[]) if has == "all" else dict(missing=["a"]) for tag, has in case["has"].items()}
                found = themes.theme_texts(dict(suites=releases), dict(contract=case["contract"], suites=texts), case["on"])
                self.assertEqual(found["texts"]["en"]["from"] if "texts" in found else None, case["from"])

    def test_where_one_stands(self):
        for case in CASES["places"]:
            with self.subTest(case["name"]):
                self.assertEqual(themes.theme_place(dict(case, notes=case.get("notes", [])), case["tick"]), case["place"])
        for case in CASES["offers"]:
            for tick in (None, True, False):
                place = themes.theme_place(case["offer"], tick)
                self.assertTrue(place["below"] or place["further"] and not place["ticked"], (case["name"], tick, "what is ticked stands below the suite"))

    def test_what_is_new(self):
        for case in CASES["news"]:
            with self.subTest(case["name"]):
                theme, record = dict(TILES, **case.get("change", {})), case["installed"]
                offer = themes.theme_offer(INDEX, theme, suite(), record and dict(folder="x", record=record))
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
            themes.prepare_theme(EDGETX, INDEX, TILES, suite())
        with patch.object(themes, "fetch", gone), self.assertRaises(themes.ThemesChanged):
            themes.prepare_theme(EDGETX, INDEX, TILES, suite())


UNASKED = object()


class Writing(unittest.TestCase):
    """On an EdgeTX card; WritingEthos has the same on an Ethos card."""
    system, new, files, suite_files, package = EDGETX, NEW, CARD, SUITE_ON_CARD, SUITE
    others = (("another language", {LOCALE: 'local BAKED = "en"'}), ("another version", {"SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 1\nM.MINOR = 0\nM.PATCH = 0\n"}),
              ("built from source", {"SCRIPTS/RFSUITE/core/build.txt": "0123456789abcdef-0.3.0-master-0123456789ab"}))

    def language(self, name):
        """The suite on the card has this language from now on."""
        (self.root / LOCALE).write_text(f'local BAKED = "{name}"')

    def unreadable(self):
        """The language of the suite on the card cannot be read."""
        plain = CardStore.read

        def read(store, path):
            if path == LOCALE:
                raise OSError("bad sector")
            return plain(store, path)
        return patch.object(CardStore, "read", read)

    def card(self, files=None, suite_on_card=None):
        """With the suite the themes are prepared for."""
        files, suite_on_card = self.files if files is None else files, self.suite_files if suite_on_card is None else suite_on_card
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name).resolve()
        populate(self.root, {path: text for path, text in dict(suite_on_card, **files).items() if text is not None})
        return self.root

    def installer(self):
        return themes.ThemeInstaller(self.system, POLICIES, CardStore(self.root))

    def unasked(self, theme="demo-tiles"):
        """What a pilot agrees to who has seen no question: nothing, where there is one."""
        question = self.question(theme)
        return None if question and question[0] else question

    def install(self, theme=TILES, on=None, files=None, agreed=UNASKED):
        """The suite on the card gets the language of `on` first."""
        found = core.recognise(CardStore(self.root))["packages"].get(self.system.package)
        if on and found and found[1] != on["language"]:
            self.language(on["language"])
        self.installer().install(INDEX, theme, on or suite(), files or prepared(on=on), self.unasked(theme["id"]) if agreed is UNASKED else agreed)

    def remove(self, agreed=UNASKED):
        self.installer().remove("demo-tiles", self.unasked() if agreed is UNASKED else agreed)

    def question(self, theme="demo-tiles"):
        return themes.theme_question(self.system, CardStore(self.root), theme)

    def kind(self, theme="demo-tiles"):
        question = self.question(theme)
        return question and question[0]

    def contents(self, below=""):
        base = self.root / below
        return {path.relative_to(base).as_posix(): path.read_bytes() for path in sorted(base.rglob("*")) if path.is_file()}

    def state(self):
        return themes.installed_themes(self.system, CardStore(self.root)).get("demo-tiles")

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
        on_card = self.contents(self.new + "/demo-tiles")
        # The same bytes as the web page writes: its tests hold it to this file too.
        self.assertEqual(on_card.pop("installed.json"), (FIXTURE / "installed.json").read_bytes().rstrip(b"\n"))
        self.assertEqual(on_card, {file["path"]: file["data"] for file in files})
        self.assertFalse((self.root / "RFUPDATE").exists(), "nothing of the updater is left beside it")
        picture = dict(path="img/a.png", size=3, sha256=core.sha(b"png"), data=b"png")
        english = [file for file in prepared(on=suite(language="en")) if file["path"] != "tiles.lua"]
        self.install(dict(TILES, version="1.2.0"), suite(language="en"), english + [picture])
        self.assertEqual(set(self.contents(self.new + "/demo-tiles")), {file["path"] for file in english} | {"img/a.png", "installed.json"})
        self.install(on=suite())
        self.assertFalse((self.root / self.new / "demo-tiles" / "img").exists())
        self.remove()
        self.assertEqual(self.contents(), before)
        self.assertFalse((self.root / self.new / "demo-tiles").exists())

    def test_a_folder_that_is_named_like_the_record(self):
        self.card(dict(self.files, **{self.new + "/odd/installed.json/init.lua": "a folder of that name"}))
        store = CardStore(self.root)
        self.assertIsNone(themes.installed_themes(self.system, store)["odd"]["record"])
        self.assertEqual(self.kind("odd"), "own")

    def test_hundreds_of_files(self):
        picture = b"a small picture"
        many = dict(TILES, files=TILES["files"] + [dict(path=f"img/{i}.png", size=len(picture), sha256=core.sha(picture)) for i in range(394)])
        asked, broken = [], []

        def fetch(url, limit, timeout=20):
            asked.append(url)
            return b"x" if url.endswith(tuple(broken or ["?"])) else picture if "/img/" in url else published(url, limit)
        with patch.object(themes, "fetch", fetch):
            files = themes.prepare_theme(self.system, INDEX, many, suite())
            self.assertEqual([file["path"] for file in files], [file["path"] for file in many["files"]])
            asked.clear()
            broken.append("img/20.png")
            with self.assertRaisesRegex(ValueError, "File verification failed: img/20.png"):
                themes.prepare_theme(self.system, INDEX, many, suite())
            self.assertLess(len(asked), 400, "the others are not asked for any more")
        self.card()
        self.install(many, files=files)
        self.assertEqual(len(self.state()["record"]["files"]), 400)

    def test_a_pilots_own_theme(self):
        self.card(dict(self.files, **{self.new + "/Demo-Tiles/init.lua": "mine", self.new + "/Demo-Tiles/sub/x.lua": "mine too"}))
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
            populate(self.root, {self.new + "/Demo-Tiles/installed.json": content})
            self.assertEqual(self.kind(), "own", content)
        # The yes was for what was there then: a file that came, changed or went since is asked about again.
        folder, seen = self.root / self.new / "Demo-Tiles", self.question()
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
                    (self.root / self.new / "demo-tiles" / "preflight.lua").unlink()
                else:
                    populate(self.root, {f"{self.new}/demo-tiles/{path}": "by hand"})
                self.assertEqual(self.kind(), "changed")
                for work in (self.install, self.remove):
                    with self.assertRaisesRegex(ValueError, "folder has changed"):
                        work()
                self.assertEqual(self.contents(self.new + "/demo-tiles").get(path), None if path == "deleted" else b"by hand")
                self.remove(self.question())
                self.assertFalse((self.root / self.new / "demo-tiles").exists())

    def test_not_beside_an_unfinished_installation_or_on_another_card(self):
        self.card(suite_on_card={})
        data = archive(self.package)
        with patch.object(Installer, "write_directly", side_effect=Cut("cut")), self.assertRaises(Cut):
            Installer(POLICIES, CardStore(self.root)).install(local_release(self.system.package, "local.zip", data), data)
        before = self.contents()
        with self.assertRaisesRegex(ValueError, "Finish or cancel the existing updater transaction first"):
            self.install()
        self.assertEqual(self.contents(), before)
        self.card({"notes.txt": "no card"}, {})
        with self.assertRaisesRegex(ValueError, f"Select the root of a {self.system.name} radio card"):
            self.install()
        with self.assertRaisesRegex(ValueError, "Invalid theme"):
            self.installer().remove("../../RFSUITE", None)

    def test_an_installation_of_the_suite_leaves_them_alone(self):
        self.card(dict(self.files, **self.suite_files))
        self.install()
        before, data = self.contents(self.new), archive(self.package)
        Installer(POLICIES, CardStore(self.root)).install(local_release(self.system.package, "local.zip", data), data)
        self.assertEqual(self.contents(self.new), before)

    def test_an_update_needs_no_room_for_what_it_replaces(self):
        self.card()
        self.install()
        with patch("themes.shutil.disk_usage", return_value=type("Usage", (), {"free": 4096})()), patch("themes.cluster_size", return_value=512):
            self.install(dict(TILES, version="1.2.0"))
        self.assertEqual(self.state()["record"]["version"], "1.2.0")

    def test_a_discard_of_the_suite_leaves_them_alone(self):
        self.card(dict(self.files, **self.suite_files))
        self.install()
        before, data = self.contents(self.new), archive(self.package)
        with patch.object(Installer, "apply", side_effect=Cut("cut")), self.assertRaises(Cut):
            Installer(POLICIES, CardStore(self.root)).install(local_release(self.system.package, "local.zip", data), data)
        Installer(POLICIES, CardStore(self.root)).cancel()
        self.assertFalse((self.root / "RFUPDATE").exists())
        self.assertEqual(self.contents(self.new), before)

    def test_the_package_writers_folder_is_not_touched(self):
        """Another updater may be writing through it, or have left something in it."""
        self.card(dict(self.files, **{"RFUPDATE/native-writes/tmpabc": "a file on its way"}))
        with patch.object(CardStore, "write", side_effect=AssertionError("its way goes through that folder")):
            self.install()
            self.remove()
        self.assertEqual(self.contents("RFUPDATE"), {"native-writes/tmpabc": b"a file on its way"})

    def test_not_for_another_suite_than_the_one_that_is_on_the_card_when_it_is_written(self):
        for name, files in self.others:
            with self.subTest(name):
                self.card(dict(self.files, **files))
                before = self.contents()
                with self.assertRaisesRegex(ValueError, "RFSuite on the card has changed"):
                    self.installer().install(INDEX, TILES, suite(), prepared(), None)
                self.assertEqual(self.contents(), before)
        self.card()
        self.install()
        self.language("en")
        self.remove()
        self.assertFalse((self.root / self.new / "demo-tiles").exists(), "a removal does not ask for the suite")

    def test_beside_an_unfinished_theme_only_the_pilots_files_are_asked_about(self):
        old, files = [dict(file, path="old.lua") if file["path"] == "tiles.lua" else file for file in prepared(on=suite(language="en"))], prepared()
        for name in ("old.lua", "tiles.lua"):  # files of the old version still there, and some of the new one
            with self.subTest(name):
                self.card()
                self.install(dict(TILES, version="1.0.0"), suite(language="en"), old)
                self.language("de")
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
                folder = self.root / self.new / "demo-tiles"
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
                on_card = self.contents(self.new + "/demo-tiles")
                self.assertNotIn("before", json.loads(on_card.pop("installed.json")))
                self.assertEqual(on_card, {file["path"]: file["data"] for file in files})

    def test_what_the_pilot_agreed_to_lose_is_not_asked_about_again_after_a_cut(self):
        def cut(theme):  # right after the record
            with patch.object(themes.ThemeInstaller, "_clear", side_effect=Cut("cut")), self.assertRaises(Cut):
                self.install(theme, agreed=self.question())
            return json.loads(self.contents(self.new + "/demo-tiles")["installed.json"])
        self.card(dict(self.files, **{self.new + "/demo-tiles/init.lua": "mine", self.new + "/demo-tiles/a.lua": "mine too"}))
        self.assertEqual([file["path"] for file in cut(TILES)["before"]], ["a.lua", "init.lua"])
        self.assertIsNone(self.kind())
        self.card()
        self.install()
        populate(self.root, {self.new + "/demo-tiles/tiles.lua": "changed"})
        for version in ("2.0.0", "3.0.0", "4.0.0"):
            record = cut(dict(TILES, version=version))
            self.assertEqual((record["version"], [file["path"] for file in record["before"]]), (version, ["tiles.lua"]), "repeated cuts do not add up")
            self.assertIsNone(self.kind())
        self.remove()
        self.assertFalse((self.root / self.new / "demo-tiles").exists())

    def test_a_yes_ends_when_the_reason_is_gone_and_an_unreadable_suite_is_none(self):
        self.card()
        self.install()
        file = self.root / self.new / "demo-tiles" / "preflight.lua"
        kept = file.read_bytes()
        file.write_text("changed")
        asked = self.question()
        file.write_bytes(kept)
        with self.assertRaisesRegex(ValueError, "folder has changed"):
            self.remove(asked)
        self.assertTrue(file.is_file())
        self.card(dict(self.files, **{self.new + "/demo-tiles/init.lua": "mine", self.new + "/demo-tiles/init.lua.crswap": "mine too"}))
        seen = self.question()
        (self.root / self.new / "demo-tiles" / "init.lua.crswap").write_text("changed since")
        with self.assertRaisesRegex(ValueError, "folder has changed"):
            self.install(agreed=seen)
        self.card()
        with self.unreadable(), self.assertRaisesRegex(ValueError, "Not everything about RFSuite on the card could be read"):
            self.installer().install(INDEX, TILES, suite(language="en"), prepared(on=suite(language="en")), None)

    def test_a_yes_is_for_the_installation_the_pilot_was_shown(self):
        self.card()
        self.install(dict(TILES, version="1.0.0"))
        store = CardStore(self.root)
        with self.assertRaisesRegex(ValueError, "folder has changed"):
            themes.theme_question(self.system, store, "demo-tiles", None)  # there was none when the pilot looked
        first = self.state()["record"]
        asked = themes.theme_question(self.system, store, "demo-tiles", first)
        self.assertIsNone(asked[0], "nothing to warn of")
        self.install()  # by another updater, as whole as the one before
        before = self.contents()
        for work in (lambda: themes.theme_question(self.system, store, "demo-tiles", first), lambda: self.remove(asked), lambda: self.remove(None),
                     lambda: self.install(dict(TILES, version="2.0.0"), agreed=asked), lambda: self.install(agreed=None)):
            with self.assertRaisesRegex(ValueError, "folder has changed"):
                work()
        self.assertEqual(self.contents(), before)
        # It ends between any two reads of the question: refused at once, or the yes is not for the new one.
        now, record, plain = self.state()["record"], self.root / self.new / "demo-tiles" / "installed.json", CardStore.read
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
                    agreed = themes.theme_question(self.system, store, "demo-tiles", now)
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
        last = themes.theme_question(self.system, store, "demo-tiles", self.state()["record"])
        self.remove(last)
        with self.assertRaisesRegex(ValueError, "folder has changed"):
            self.install(agreed=last)  # it is gone meanwhile
        self.assertFalse((self.root / self.new / "demo-tiles").exists())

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
                self.language("de")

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
                on_card = {path: data for path, data in self.contents(self.new + "/demo-tiles").items() if path != "installed.json" and not path.rsplit("/", 1)[-1].startswith("._")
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
            on_card = self.contents(self.new + "/demo-tiles")
            self.assertEqual(json.loads(on_card.pop("installed.json"))["state"], "installed")
            self.assertEqual(on_card, whole[0])

        def gone():
            self.remove()
            # Cut between the record and its folder: an empty folder, which neither RFSuite nor the updater takes for a theme.
            self.assertFalse([path for path in self.contents(self.new + "/demo-tiles") if not path.startswith("._")])
            self.assertIsNone(self.state())
        for installed in (False, True):
            every_cut(installed, lambda: self.install(files=files), again)
        every_cut(True, self.remove, gone)


class WritingEthos(Writing):
    system, new, package = themes.SYSTEMS["Ethos"], "scripts/rfsuite.user/dashboard", ETHOS
    files = {"radio.bin": "radio", "sdcard.cpuid": "marker", "models/model.bin": "pilot model", "scripts/other/main.lua": "another script",
             "scripts/rfsuite.user/settings.ini": "[dashboard]\ntheme_preflight=user/demo-tiles", new + "/mine/init.lua": "the pilot's own theme"}
    suite_files = {"scripts/rfsuite/main.lua": 'local version = {major = 0, minor = 3, revision = 0, suffix = ""}',
                   "scripts/rfsuite/audio/en/beep.wav": "beep", "scripts/rfsuite/audio/de/beep.wav": "beep"}
    others = (("another language", {"scripts/rfsuite/audio/de/beep.wav": None}), ("another version", {"scripts/rfsuite/main.lua": "major = 1, minor = 0, revision = 0"}),
              ("built from source", {"scripts/rfsuite/main.lua": 'major = 0, minor = 3, revision = 0, suffix = "0.3.0-master-0123456789ab"'}))

    def language(self, name):
        audio = self.root / "scripts/rfsuite/audio"
        shutil.rmtree(audio)
        populate(audio, {f"{folder}/beep.wav": "beep" for folder in ("en", name)})

    def unreadable(self):
        """More than one language beside English, as in the package of 2.2.0."""
        populate(self.root, {"scripts/rfsuite/audio/fr/beep.wav": "bip"})
        return contextlib.nullcontext()

    def test_the_folder_is_the_one_rfsuite_reads(self):
        self.card(dict(self.files, **{"SCRIPTS/TOOLS/rfsuite.user/preferences.lua": "no matter on this system"}))
        self.install()
        self.assertTrue((self.root / self.new / "demo-tiles" / "init.lua").is_file())
        self.assertEqual(self.state()["record"]["state"], "installed")

    def test_neither_takes_the_card_of_the_other(self):
        self.card()
        before = self.contents()
        with self.assertRaisesRegex(ValueError, "Select the root of a EdgeTX radio card"):
            themes.ThemeInstaller(EDGETX, POLICIES, CardStore(self.root)).install(INDEX, TILES, suite(), prepared(), None)
        self.assertEqual(self.contents(), before)
        self.card(Writing.files, Writing.suite_files)
        before = self.contents()
        with self.assertRaisesRegex(ValueError, "Select the root of a Ethos radio card"):
            self.installer().install(INDEX, TILES, suite(), prepared(), None)
        self.assertEqual(self.contents(), before)


class Then(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.fromisoformat(INDEX["generatedAt"].replace("Z", "+00:00"))


class Themes(Window):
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
            self.settle(lambda: not any(panel.loading or panel.waiting for panel in self.app.panels.values()))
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
            yield from Themes.widgets(child, kind)

    def lines(self):
        """Every theme of the panel: what stands in its row, in order."""
        return [self.words(row) for row in self.app.themes.panel.winfo_children() if isinstance(row, tk.ttk.Frame)]

    def rows(self):
        """The themes on the card that the updater can remove: name, version and publisher, what else is said."""
        return [words[:-1] for words in self.lines() if words[-1] == "Remove"]

    def window(self):
        """The window of the further themes, opened if it is not."""
        if not self.app.themes.further:
            self.app.themes.add.invoke()
        return self.app.themes.further

    def further(self):
        """Every theme of that window: what stands in its row, in order."""
        found = [self.words(row) for row in self.window().body.winfo_children() if isinstance(row, tk.ttk.Frame)]
        self.app.themes.further.close()
        return found

    def place(self, name):
        """Where that theme stands: below the suite, else in the window of the further ones."""
        panel = self.app.themes.panel
        return panel if name in self.words(panel) else self.window().body

    def tick(self, name, place=None):
        """The tick in the row of that theme."""
        row = next(row for row in (place or self.place(name)).winfo_children() if name in self.words(row) and isinstance(row, tk.ttk.Frame))
        return next(self.widgets(row, tk.ttk.Checkbutton))

    def pick(self, *names):
        """Ticks them in the window of the further themes, and closes it."""
        for name in names:
            self.tick(name, self.window().body).invoke()
        self.app.themes.further.close()

    def keyboard_on(self, widget):
        """Waits until the keyboard stands on what `widget` gives; the window has to be on the screen for it."""
        self.settle(lambda: self.root.focus_lastfor() is widget(), 20)

    def ticked(self):
        names = [shown["name"] for shown in self.app.themes.selected()]
        self.assertLessEqual(set(names), {line[0] for line in self.lines()}, "whatever is ticked stands below the suite")
        return names

    def install(self):
        self.app.install_button.invoke()
        self.settle(lambda: not self.app.busy)

    def page(self):
        """The open window of a theme, None without one."""
        dialog = self.app.themes.dialog
        return dialog.window if dialog else None

    def click(self, widget, name):
        """A press on the row that begins with that name."""
        label = next(label for label in self.widgets(widget, tk.ttk.Label) if str(label["text"]) == name)
        label.event_generate("<ButtonRelease-1>")

    def details(self, name):
        self.click(self.place(name), name)

    def press(self, text, theme):
        """The button of that text in the details of that theme; the window of the further ones is closed behind it."""
        if not self.app.themes.dialog:
            self.details(theme)
        next(button for button in self.widgets(self.page(), tk.ttk.Button) if str(button["text"]) == text).invoke()
        if self.app.themes.further:
            self.app.themes.further.close()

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
            store, system = CardStore(path), self.app.themes.system
            themes.ThemeInstaller(system, POLICIES, store).install(INDEX, dict(THEMES[name], version=version or THEMES[name]["version"]), suite(), prepared(THEMES[name]), themes.theme_question(system, store, name))


class Panel(Themes):
    def test_as_the_window_opens(self):
        """No card yet: the themes stand there, calm, and what an older updater stored about them counts for nothing."""
        i18n.store_setting("themes", False)
        self.app.themes.index, self.app.themes.loading = None, True
        self.app.language.set("Deutsch")
        self.app.change_language()
        self.assertEqual(self.words(), ["Dashboard-Themes (Vorschau)", "Themes werden geladen..."])
        self.app.language.set("English")
        self.app.change_language()
        self.app.themes.loading = False
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.words(), ["Dashboard themes (preview)", "Choose the radio card first to install a theme.", "Add themes…"])
        self.assertEqual(self.further(), [["Demo Gauge", "0.9.2 | Example"], ["Demo Later", "2.0.0 | Example"], ["Demo Tiles", "1.1.0 | Example"]], "to look at")
        self.assertIn("Choose the radio card first to install a theme.", self.words(self.window().body))
        self.assertTrue(all(self.tick(name).instate(["disabled"]) for name in ("Demo Gauge", "Demo Later", "Demo Tiles")))
        self.app.choose_tab("Ethos")
        self.assertFalse(self.app.themes.panel.winfo_manager(), "on the EdgeTX tab only")
        self.app.choose_tab("EdgeTX")
        self.assertTrue(self.app.themes.panel.winfo_manager())

    def test_the_other_tab_installs_none(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.pick("Demo Tiles")
        self.app.choose_tab("Ethos")
        self.assertEqual(self.ticked(), [])
        self.app.choose_tab("EdgeTX")
        self.assertEqual(self.ticked(), ["Demo Tiles"])

    def test_a_list_that_does_not_come_is_one_line(self):
        """And it holds up nothing: the packages can be installed before, while and after it fails."""
        held = threading.Event()
        self.addCleanup(held.set)

        def unreachable(url, limit):
            held.wait(60)
            raise ConnectionResetError("lost")
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        scripts = next(row for row in self.app.rows if row.policy["id"] == "lua-scripts")
        with patch.object(self.app.catalog, "downloadable", return_value=True), patch("core.RETRY_PAUSES", ()), patch("tkinter.messagebox.showerror") as said:
            scripts.checked.set(True)
            scripts.ticked()
            for answer, error in ((unreachable, "lost"), (lambda *_: b"<html>", "Expecting value"), (lambda *_: json.dumps(dict(INDEX, format=2)).encode(), "Invalid list of themes.")):
                self.answer = answer
                self.app.themes.load()
                self.assertEqual((self.app.busy, str(self.app.install_button["state"])), (False, "normal"))
                self.assertEqual(self.words(), ["Dashboard themes (preview)", "Loading the themes..."])
                held.set()
                self.settle(lambda: self.app.themes.failure)
                words = self.words()
                self.assertEqual((len(words), words[1].startswith("The list of themes could not be loaded: ")), (2, True), words)
                self.assertIn(error, words[1])
                self.assertEqual((self.app.busy, str(self.app.install_button["state"])), (False, "normal"))
            held.clear()
            self.answer, installed = unreachable, []
            self.app.themes.load()
            with patch("tkinter.messagebox.askyesno", return_value=True), patch.object(self.app.catalog, "download", return_value=b""), patch("app.install_kept", lambda _installer, release, _data: installed.append(release["packageId"])):
                self.install()
            self.assertEqual((installed, self.app.themes.loading, self.app.status.get()), (["lua-scripts"], True, "Installation complete."), "installed while the list is asked for")
            held.set()
            self.settle(lambda: self.app.themes.failure)
        said.assert_not_called()
        self.assertFalse(self.app.log_open, "nor does the log open")

    def test_a_theme_that_is_damaged_stops_no_package(self):
        """A record Python's reader gives up on, and one that cannot be read."""
        path = self.card(dict(CARD, **SUITE_ON_CARD, **{NEW + "/demo-gauge/init.lua": "x", NEW + "/demo-gauge/installed.json": "[" * 200000}))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.app.select_card(path)
        self.assertTrue(any(line[0] == "Demo Gauge" and line[2].startswith("Your own theme in the folder demo-gauge") for line in self.further()))
        with patch("theme_panel.installed_themes", side_effect=RuntimeError("anything")):
            self.app.inspect()
        self.assertIn("The themes on the card could not be read: anything", self.words())
        self.assertEqual(str(next(row for row in self.app.rows if row.policy["id"] == "lua-scripts").check["state"]), "normal")

    def test_an_installed_theme_can_be_removed_whatever_cannot_be_read_of_the_suite(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles")
        with patch("theme_panel.suite_on_card", side_effect=OSError("anything")):
            self.app.select_card(path)
            self.app.themes.load()
            self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual([row[0] for row in self.rows()], ["Demo Tiles"])
        self.assertIn("The themes on the card could not be read: anything", self.words())
        self.assertTrue(all(self.tick(name).instate(["disabled"]) for name in ("Demo Gauge", "Demo Later")), "none is offered: what the suite is was not read")

    def test_a_suite_that_can_show_none(self):
        self.app.select_card(self.card({**CARD, **SUITE_ON_CARD, "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1\n"}))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.words(), ["Dashboard themes (preview)", "RFSuite 0.2.1 cannot show themes from this list yet. They need a newer one.", "Add themes…"])
        self.assertEqual(self.further(), [["Demo Gauge", "0.9.2 | Example"], ["Demo Later", "2.0.0 | Example"], ["Demo Tiles", "1.1.0 | Example"]], "said once, not for each")
        self.assertIn("RFSuite 0.2.1 cannot show themes from this list yet. They need a newer one.", self.words(self.window().body), "above them, where the ticks are")
        self.assertTrue(self.tick("Demo Tiles").instate(["disabled"]))

    def test_the_list_and_the_details(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.words(), ["Dashboard themes (preview)", "There is no theme from the updater on this card.", "Add themes…"], "nothing else, and not the pilot's own")
        self.assertFalse([url for url in self.asked if url.endswith(".png")], "no picture of what is not shown")
        self.assertEqual(self.further(), [["Demo Gauge", "0.9.2 | Example", "Partly English"],
                                          ["Demo Later", "2.0.0 | Example", "Not compatible: needs a newer RFSuite than 0.3.0 (snapshot)"], ["Demo Tiles", "1.1.0 | Example"]])
        self.assertIn('Tick the themes you want. "Install selection" then installs them.', self.words(self.window().body))
        marks = [self.words(row)[0] for row in self.window().body.winfo_children() if any(str(label["text"]) == "Rotorflight" for label in self.widgets(row, tk.Label))]
        self.assertEqual(marks, ["Demo Tiles"], "only the maintained one has the mark")
        self.assertEqual(int(self.app.themes.panel.grid_info()["row"]), int(self.app.themes.suite_row.border.grid_info()["row"]) + 1, "right below its suite")
        self.assertLess(int(self.app.themes.panel.grid_info()["row"]), min(int(row.border.grid_info()["row"]) for row in self.app.rows if row is not self.app.themes.suite_row and row.on_tab()))
        self.settle(lambda: not self.app.themes.waiting)
        self.assertFalse([url for url in self.asked if "inflight" in url], "one picture of each, the others are not loaded yet")
        self.details("Demo Tiles")
        self.assertEqual(self.facts(), {"Publisher": ["Example"], "Version": ["1.1.0"], "Tested with": ["0.3.0 (snapshot)"], "Screens": ["800x480, 480x320, 480x272"], "Size": [f"{-(-TILES['size'] // 1024)} KB"]})
        words = self.words(self.page())
        self.assertEqual(words[:2], ["Close", "Demo Tiles"])
        self.assertEqual(words[words.index(TILES["about"]) + 1], "What is new")
        self.assertEqual(self.tables()[0], {change["version"]: [change["text"]] for change in TILES["changes"][:3]}, "as they stand, whatever is in them")
        self.assertTrue({"before the flight", "in flight", "after the flight"} < set(words))
        self.assertEqual(self.buttons(), ["Select"])
        self.settle(lambda: not self.app.themes.waiting)
        self.assertEqual(sum(1 for label in self.widgets(self.page(), tk.Label) if str(label["image"]) and str(label["background"]) == "#000000"), 3)
        for name, notes, buttons in (("Demo Gauge", "Partly English", ["Select"]), ("Demo Later", "Not compatible: needs a newer RFSuite than 0.3.0 (snapshot)", [])):
            self.app.themes.close()
            self.details(name)
            self.assertIn(notes, self.words(self.page()))
            self.assertEqual(self.buttons(), buttons)
            self.assertEqual(len(self.tables()), 2 if name == "Demo Gauge" else 1, "nothing about what is new in a theme that does not say it")
        self.assertTrue(self.app.themes.dialog.window.bind("<Escape>"))  # a key would need the focus, which a hidden window has not
        self.press("Close", "Demo Later")
        self.assertIsNone(self.app.themes.dialog)

    def test_the_ticks(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-gauge", version="0.9.0")
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.ticked(), ["Demo Gauge"], "an update is ticked, as with a package")
        self.tick("Demo Gauge").invoke()
        self.assertEqual((self.ticked(), str(self.app.install_button["state"]), self.app.install_reason["text"]), ([], "disabled", "Tick something to install first."))
        self.pick("Demo Tiles")
        self.assertEqual((self.ticked(), str(self.app.install_button["state"])), (["Demo Tiles"], "normal"), "themes alone can be installed")
        self.press("Do not select", "Demo Tiles")
        self.assertEqual((self.ticked(), self.page()), ([], None))
        self.press("Select", "Demo Tiles")
        self.assertTrue(self.tick("Demo Tiles").instate(["selected"]), "chosen in the details, ticked in the list")
        self.app.inspect()
        self.assertEqual(self.ticked(), ["Demo Tiles"], "the same card keeps them, and the one taken away stays away")
        self.app.select_card(path)
        self.assertEqual(self.ticked(), ["Demo Gauge"], "a card chosen anew does not")

    def test_what_is_on_the_card_stands_apart_from_the_further_ones(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-gauge", version="0.9.0")
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(([line[0] for line in self.lines()], [line[0] for line in self.further()]), (["Demo Gauge"], ["Demo Later", "Demo Tiles"]))
        self.tick("Demo Gauge").invoke()
        self.assertEqual((self.ticked(), [line[0] for line in self.lines()], [line[0] for line in self.further()]), ([], ["Demo Gauge"], ["Demo Later", "Demo Tiles"]),
                         "an update that was taken away does not come back among the further ones")
        self.pick("Demo Tiles")
        self.assertEqual((self.ticked(), self.lines()[1]), (["Demo Tiles"], ["Demo Tiles", "1.1.0 | Example", "Will be installed"]), "what is chosen stands below those on the card")
        self.assertTrue(self.tick("Demo Tiles", self.window().body).instate(["selected"]), "and is still ticked among the further ones")
        self.app.themes.close()
        self.app.inspect()
        self.assertEqual((self.ticked(), len(self.lines())), (["Demo Tiles"], 2), "the same card keeps it")
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual((self.ticked(), len(self.lines())), (["Demo Tiles"], 2), "and the list loaded again")
        self.app.language.set("Deutsch")
        self.app.change_language()
        self.assertEqual((self.ticked(), self.lines()[1]), (["Demo Tiles"], ["Demo Tiles", "1.1.0 | Example", "Vorgemerkt"]), "and another language")
        self.root.deiconify()
        self.tick("Demo Gauge").focus_set()
        self.keyboard_on(lambda: self.tick("Demo Gauge"))
        self.app.themes.draw()
        self.app.themes.draw()  # and once more before it is on the screen
        self.keyboard_on(lambda: self.tick("Demo Gauge"))  # where it was
        self.tick("Demo Tiles").focus_set()
        self.keyboard_on(lambda: self.tick("Demo Tiles"))
        self.tick("Demo Tiles").invoke()
        self.assertEqual((self.ticked(), [line[0] for line in self.lines()]), ([], ["Demo Gauge"]), "its tick takes it away again")
        self.keyboard_on(lambda: self.app.themes.add)  # and goes on from there
        self.assertTrue(self.tick("Demo Tiles").instate(["!selected"]), "among the further ones too")
        self.app.themes.close()
        self.pick("Demo Tiles")
        self.app.select_card(path)
        self.assertEqual((self.ticked(), len(self.lines())), (["Demo Gauge"], 1), "a card chosen anew does not keep it")

    def test_a_theme_for_a_newer_suite_is_to_be_had_with_that_one(self):
        """The contract decides, no version: the list has releases that serve it, and one of them may come in the same go."""
        later = dict(THEMES["demo-later"], suites={"snapshot/2.0.0": TILES["suites"]["snapshot/0.3.0"]})
        tiles = dict(TILES, suites={**TILES["suites"], "snapshot/2.0.0": TILES["suites"]["snapshot/0.3.0"]})
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[later, tiles], suites=[dict(tag="snapshot/3.0.0", contract=3), dict(tag="snapshot/2.0.0", contract=2), *INDEX["suites"]])).encode() \
            if url.endswith("themes.json") else published(url, limit)
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        note = "Not compatible: needs a newer RFSuite than 0.3.0 (snapshot)"
        self.assertEqual(self.further(), [["Demo Later", "2.0.0 | Example", note], ["Demo Tiles", "1.1.0 | Example"]], "shown, with the reason")
        self.assertTrue(self.tick("Demo Later").instate(["disabled"]), "and not to be ticked")
        with patch.object(self.app, "planned_suite", return_value=("2.0.0", "de", "snapshot/2.0.0")):
            self.app.themes.draw()
            self.pick("Demo Tiles", "Demo Later")
            self.assertEqual(self.lines()[0], ["Demo Later", "2.0.0 | Example", "Will be installed"], "with a suite that has the contract it is as any other")
            run = self.app.themes.prepare()
            self.assertEqual((run.names, run.warnings), (["Demo Later 2.0.0", "Demo Tiles 1.1.0"], []))
        self.app.themes.draw()
        self.assertEqual((self.ticked(), self.lines()[0]), (["Demo Tiles"], ["Demo Later", "2.0.0 | Example", note]), "without that suite it stays in sight and is not installed")
        store, system = CardStore(path), self.app.themes.system
        older = dict(TILES, id="demo-later", version="1.0.0")  # one of contract 1, as it was before
        themes.ThemeInstaller(system, POLICIES, store).install(INDEX, older, suite(), prepared(TILES), themes.theme_question(system, store, "demo-later"))
        self.app.inspect()
        self.assertEqual((self.rows()[0], self.ticked()), (["Demo Later", "1.0.0 | Example", "Up to date"], ["Demo Tiles"]), "an older one of it on the card stays as it is and can be removed; the update is not offered")

    def test_a_suite_that_no_longer_serves_a_theme(self):
        self.answer = lambda url, limit: json.dumps(dict(INDEX, suites=[dict(entry, contract=3, contractFrom=2) if entry["tag"] == "snapshot/0.3.0" else entry for entry in INDEX["suites"]])).encode() \
            if url.endswith("themes.json") else published(url, limit)
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.further()[1:], [["Demo Later", "2.0.0 | Example", "Not compatible: texts missing in RFSuite 0.3.0 (snapshot)"], ["Demo Tiles", "1.1.0 | Example", "Made for an older RFSuite: does not work with 0.3.0 (snapshot)"]])
        self.pick("Demo Tiles")
        with patch("tkinter.messagebox.askyesno", return_value=False) as question:
            self.install()
        self.assertTrue(question.call_args.args[1].startswith("Theme Demo Tiles: Made for an older RFSuite: does not work with 0.3.0 (snapshot).\n\nInstall theme Demo Tiles 1.1.0?"))

    def test_the_details_open_above_the_further_ones(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        further = self.window()
        self.click(further.body, "Demo Gauge")
        # Not by a click: the window below cannot be reached while the details have the grab.
        self.app.themes.details(next(shown for shown in self.app.themes.themes() if shown["id"] == "demo-tiles"))
        self.assertEqual((self.app.themes.further, self.words(self.page())[1]), (further, "Demo Tiles"), "one at a time")
        self.app.themes.dialog.close()
        self.assertEqual((self.app.themes.further, self.app.themes.dialog, bool(further.window.winfo_exists()), further.window.grab_status()), (further, None, True, "local"), "and they lead back")
        self.click(further.body, "Demo Tiles")
        next(button for button in self.app.themes.dialog.buttons if str(button["text"]) == "Select").invoke()
        self.assertIs(self.app.themes.further, further)
        self.assertTrue(self.tick("Demo Tiles", further.body).instate(["selected"]), "chosen there, ticked here")
        self.app.themes.enable(False)
        self.assertTrue(self.tick("Demo Tiles", further.body).instate(["disabled"]), "off while an action runs")
        self.app.themes.enable(True)
        self.click(further.body, "Demo Gauge")
        details = self.page()
        further.close()
        self.assertEqual((self.app.themes.dialog, bool(details.winfo_exists())), (None, False), "closed, it takes the details with it")
        self.assertEqual((self.ticked(), self.app.themes.further), (["Demo Tiles"], None), "a closed window keeps what was ticked")

    def test_a_window_that_fails_while_it_is_filled_locks_nothing(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        further = self.window()
        shown = self.app.themes.themes()[0]
        with patch("theme_panel.ThemeDialog.details", side_effect=RuntimeError("anything")), self.assertRaises(RuntimeError):
            self.app.themes.details(shown)
        self.assertEqual((self.app.themes.dialog, further.window.grab_status()), (None, "local"), "the window below goes on working")
        further.close()
        with patch.object(self.app.themes, "row", side_effect=RuntimeError("anything")), self.assertRaises(RuntimeError):
            self.app.themes.add_themes()
        self.assertEqual((self.app.themes.further, self.root.grab_current()), (None, None), "and so does the main one")

    def test_when_all_of_the_list_are_on_the_card(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles")
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[TILES])).encode() if url.endswith("themes.json") else published(url, limit)
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.words(self.window().body), ["All themes from the list are already on the card."])

    def test_the_installation_and_the_removal(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.pick("Demo Tiles", "Demo Gauge")
        with patch("tkinter.messagebox.askyesno", return_value=False):
            self.install()
        self.assertEqual((self.ticked(), (Path(path) / NEW / "demo-tiles").exists()), (["Demo Gauge", "Demo Tiles"], False), "a no changes nothing")
        with patch("tkinter.messagebox.askyesno", return_value=True) as question:
            self.install()
            self.assertIn("Install theme Demo Gauge 0.9.2, theme Demo Tiles 1.1.0?", question.call_args.args[1])
            self.assertEqual(question.call_count, 1, "both are asked about once")
            self.assertEqual(self.rows(), [["Demo Gauge", "0.9.2 | Example", "Partly English", "Up to date"], ["Demo Tiles", "1.1.0 | Example", "Up to date"]])
            self.assertIn("Themes installed: Demo Gauge 0.9.2, Demo Tiles 1.1.0. Choose one on the radio", self.log())
            self.assertEqual(self.ticked(), [], "there is nothing left to install")
            held = []
            remove = next(button for button in self.app.themes.controls if str(button.cget("text")) == "Remove")
            with patch("app.awake", side_effect=lambda refused: held.append("removal") or contextlib.nullcontext()):
                self.root.deiconify()
                remove.focus_set()
                self.keyboard_on(lambda: remove)
                remove.invoke()  # in the row itself
            self.settle(lambda: not self.app.busy)
            self.assertIn("Remove the theme Demo Gauge from", question.call_args.args[1])
            self.assertEqual([row[0] for row in self.rows()], ["Demo Tiles"])
            self.keyboard_on(lambda: self.app.themes.add)  # its row is gone
            self.press("Remove", "Demo Tiles")
            self.settle(lambda: not self.app.busy)
        self.assertEqual((self.rows(), held, self.ticked()), ([], ["removal"], []), "the computer is kept awake for it too, and what was removed is not offered ticked")

    def test_one_that_fails_does_not_stop_the_others(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", version="1.0.0")
        self.installed(path, "demo-gauge", version="0.9.0")
        (Path(path) / NEW / "demo-tiles" / "extra.lua").write_text("added by hand")
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual([(row[0], row[1], row[-1]) for row in self.rows()], [("Demo Gauge", "0.9.0 → 0.9.2 | Example", "Update"), ("Demo Tiles", "1.0.0 → 1.1.0 | Example", "Update")])
        real = themes.ThemeInstaller._write

        def full(installer, name, data):
            if "demo-gauge" in name and name.endswith("preflight.lua"):
                raise OSError("no room for it")
            real(installer, name, data)
        with patch("tkinter.messagebox.askyesno", return_value=True) as question, patch("tkinter.messagebox.showerror") as said, patch.object(themes.ThemeInstaller, "_write", full):
            self.install()
        self.assertTrue(question.call_args.args[1].startswith("Files of the theme Demo Tiles on the card were changed, added or deleted by hand. These changes will be lost.\n\nInstall theme Demo Gauge"))
        self.assertEqual(said.call_args.args[1], "The theme Demo Gauge was not installed: no room for it")
        self.assertIn("Themes installed: Demo Tiles 1.1.0.", self.log())
        self.assertEqual([(row[0], row[2]) for row in self.rows()], [("Demo Gauge", "Not finished: install it again | Partly English"), ("Demo Tiles", "Up to date")])

        def refuse(url, limit):
            if "demo-tiles/radio" in url:
                raise ConnectionResetError("lost")
            return published(url, limit)
        self.answer = refuse
        self.installed_again(path, "demo-tiles")
        self.app.inspect()
        self.tick("Demo Gauge").invoke()
        with patch("tkinter.messagebox.askyesno", return_value=True), patch("tkinter.messagebox.showerror") as said, patch("core.RETRY_PAUSES", ()):
            self.install()
        self.assertTrue(said.call_args.args[1].startswith("The theme Demo Tiles was not installed: "))
        self.assertEqual([(row[0], row[-1]) for row in self.rows()], [("Demo Gauge", "Up to date"), ("Demo Tiles", "Update")], "nor does one that cannot be downloaded; its folder is as it was")

    def test_the_suite_that_is_ticked_is_the_one_they_are_for(self):
        """And it is installed before them. The list knows RFSuite 1.0.0 and 0.3.0; on the card is 0.2.1, which has no contract."""
        path = self.card({**CARD, **SUITE_ON_CARD, "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1\n"})
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertTrue(self.tick("Demo Tiles").instate(["disabled"]))
        self.assertIn("RFSuite 0.2.1 cannot show themes from this list yet. They need a newer one.", self.words())
        one = next(release for release in self.app.catalog.releases if release["packageId"] == "edgetx-suite")  # whatever languages the catalogue has
        self.app.catalog.releases = [dict(one, tag=f"snapshot/{version}", version=version, language="de", channel="snapshot", file=f"{version}.zip") for version in ("0.3.0", "0.2.1")]
        self.app.include_test.set(True)
        self.assertIsNotNone(self.app.themes.further)
        self.app.toggle_test()
        self.assertIsNone(self.app.themes.further, "the window was for the suite on the card, and now an update of it is ticked")
        row = self.app.themes.suite_row
        names = {tag: name for name, tag in row.labels.items()}
        row.versions.set(names["snapshot/0.3.0"])
        row.change_version("de")
        row.chosen_by_hand()
        self.assertEqual(self.app.planned_suite(row), ("0.3.0", "de", "snapshot/0.3.0"))
        self.assertFalse(self.tick("Demo Tiles").instate(["disabled"]), "what is offered follows the tick")
        self.pick("Demo Tiles")
        row.checked.set(False)
        row.ticked()
        self.assertEqual((self.ticked(), self.lines()), ([], [["Demo Tiles", "1.1.0 | Example"]]), "without that suite it is not installed, but it stays in sight")
        self.assertTrue(self.tick("Demo Tiles").instate(["disabled", "!selected"]))
        row.checked.set(True)
        row.ticked()
        self.assertEqual((self.ticked(), self.lines()), (["Demo Tiles"], [["Demo Tiles", "1.1.0 | Example", "Will be installed"]]), "with it again it is")
        order = []

        def suite_installed(_installer, release, _data):
            order.append(release["packageId"])
            (Path(path) / "SCRIPTS/RFSUITE/core/lib/version.lua").write_text(SUITE_ON_CARD["SCRIPTS/RFSUITE/core/lib/version.lua"])
        real = themes.ThemeInstaller.install

        def theme_installed(installer, *args):
            order.append(args[1]["id"])
            real(installer, *args)
        with patch("tkinter.messagebox.askyesno", return_value=True), patch.object(self.app.catalog, "downloadable", return_value=True), patch.object(self.app.catalog, "download", return_value=b""), \
                patch("app.install_kept", suite_installed), patch.object(themes.ThemeInstaller, "install", theme_installed):
            self.app.availability()
            self.install()
        self.assertEqual(order, ["edgetx-suite", "demo-tiles"], self.log())
        self.assertEqual(json.loads((Path(path) / NEW / "demo-tiles/installed.json").read_text())["suite"], "snapshot/0.3.0")
        row.versions.set(names["snapshot/0.2.1"])
        row.change_version("de")
        row.chosen_by_hand()
        self.assertIn("RFSuite 0.2.1 cannot show themes from this list yet. They need a newer one.", self.words(), "a step back is held against the older one")

    def test_a_suite_that_is_another_one_than_was_chosen(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.pick("Demo Tiles")
        (Path(path) / LOCALE).write_text('local BAKED = "en"')  # by another updater
        with patch("tkinter.messagebox.askyesno", return_value=True), patch("tkinter.messagebox.showerror") as said:
            self.install()
        self.assertIn("RFSuite on the card has changed", said.call_args.args[1])
        self.assertFalse((Path(path) / NEW / "demo-tiles").exists())

    def test_the_pilots_own_under_the_name_of_one_in_the_list(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD, **{NEW + "/demo-gauge/init.lua": "the pilot's own gauge"})))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [], "the updater did not install it")
        own = "Your own theme in the folder demo-gauge: the updater removes only themes it has installed"
        self.assertIn(own + " | Partly English", self.words(self.window().body), "it is a further one, and says so")
        self.details("Demo Gauge")
        self.assertEqual(self.buttons(), ["Select"], "it is not offered for removal")
        self.app.themes.close()
        self.pick("Demo Gauge")
        with patch("tkinter.messagebox.askyesno", return_value=False) as question:
            self.install()
        self.assertTrue(question.call_args.args[1].startswith("The folder demo-gauge on the card holds a theme that the updater did not install. It will be replaced, and its files will be lost."))

    def test_an_update_of_the_language_alone(self):
        path = self.card({**CARD, **SUITE_ON_CARD, LOCALE: 'local BAKED = "en"'})
        themes.ThemeInstaller(EDGETX, POLICIES, CardStore(path)).install(INDEX, TILES, suite(language="en"), prepared(on=suite(language="en")), None)
        (Path(path) / LOCALE).write_text(SUITE_ON_CARD[LOCALE])
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0 | Example", "RFSuite has another language now", "Update"]])

    def test_a_cancel_holds_before_the_next_theme(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.pick("Demo Gauge", "Demo Tiles")
        real = themes.ThemeInstaller.install

        def pressed(installer, *args):
            self.app.events.put(("call", self.app.stop_action))  # while the first is written
            while not self.app.stop.is_set():
                time.sleep(0.01)
            real(installer, *args)
        with patch("tkinter.messagebox.askyesno", return_value=True), patch.object(themes.ThemeInstaller, "install", pressed):
            self.install()
        self.assertEqual([row[0] for row in self.rows()], ["Demo Gauge"], "the one that is written is finished")
        self.assertEqual(self.app.status.get(), "Cancelled. Not installed: Demo Tiles 1.1.0.")
        self.assertIn("Themes installed: Demo Gauge 0.9.2.", self.log())
        with patch("tkinter.messagebox.askyesno", return_value=True), patch("theme_panel.prepare_theme", side_effect=lambda *_: self.app.stop.set() or {}):
            self.install()
        self.assertFalse((Path(path) / NEW / "demo-tiles").exists(), "and none is written after one in the downloads")
        self.assertEqual(self.app.status.get(), "Cancelled. Nothing was written to the card.\n\nThemes not installed: Demo Tiles 1.1.0.")

    def test_a_cancel_among_the_downloads_does_not_hide_a_failure(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.pick("Demo Gauge", "Demo Tiles")

        def first_lost(_system, _index, theme, *_):
            if theme["id"] == "demo-gauge":
                raise ConnectionResetError("lost")
            self.app.stop.set()
            return []
        with patch("tkinter.messagebox.askyesno", return_value=True), patch("theme_panel.prepare_theme", first_lost):
            self.install()
        said = "Cancelled. Nothing was written to the card.\n\nThe theme Demo Gauge was not installed: lost\n\nThemes not installed: Demo Tiles 1.1.0."
        self.assertEqual(self.app.status.get(), said)
        self.assertEqual(self.log().count("The theme Demo Gauge was not installed: lost"), 1, "and once in the log")

    def test_a_package_that_ends_the_action_names_the_themes_behind_it(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        scripts = next(row for row in self.app.rows if row.policy["id"] == "lua-scripts")
        for error, said in ((Cancelled("Staging package", True), "Cancelled after the current file. The installation is not finished: Resume installation finishes it."), (OSError("no room for it"), "no room for it")):
            if not self.ticked():
                self.pick("Demo Tiles")
            scripts.checked.set(True)
            scripts.ticked()
            with patch("tkinter.messagebox.askyesno", return_value=True), patch("tkinter.messagebox.showerror"), patch.object(self.app.catalog, "downloadable", return_value=True), \
                    patch.object(self.app.catalog, "download", return_value=b""), patch("app.install_kept", side_effect=error):
                self.install()
            self.assertTrue(self.app.status.get().startswith(said), self.app.status.get())
            self.assertTrue(self.app.status.get().endswith("\n\nThemes not installed: Demo Tiles 1.1.0."))
        self.assertFalse((Path(path) / NEW / "demo-tiles").exists())

    def test_the_question_on_closing_is_about_themes(self):
        """No package is under way: nothing that Resume could finish."""
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.pick("Demo Tiles")
        held, writing = threading.Event(), threading.Event()
        self.addCleanup(held.set)

        def slow(*_):
            writing.set()
            held.wait(60)
        with patch("tkinter.messagebox.askyesno", return_value=True), patch.object(themes.ThemeInstaller, "install", slow):
            self.app.install_button.invoke()
            self.settle(writing.is_set)
            with patch("tkinter.messagebox.askyesno", return_value=False) as question:
                self.app.close()
            asked = question.call_args.args[1]
            self.assertIn("A theme that is being written is finished first", asked)
            self.assertNotIn("Resume", asked)
            self.assertNotIn("Nothing of the current package", asked)
            held.set()
            self.settle(lambda: not self.app.busy)

    def test_a_failure_is_said_before_the_window_closes(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.pick("Demo Tiles")
        held, writing = threading.Event(), threading.Event()
        self.addCleanup(held.set)

        def failing(*_):
            writing.set()
            held.wait(60)
            raise OSError("no room for it")
        with patch("tkinter.messagebox.askyesno", return_value=True), patch("tkinter.messagebox.showerror") as said, patch.object(themes.ThemeInstaller, "install", failing), \
                patch.object(self.root, "destroy") as gone:
            self.app.install_button.invoke()
            self.settle(writing.is_set)
            self.app.close()
            held.set()
            self.settle(lambda: gone.called)
            self.assertEqual(said.call_args.args[1], "The theme Demo Tiles was not installed: no room for it")
            # A theme fails, then a package, and the window closes.
            run = type("Run", (), {"failed": ["The theme Demo Gauge was not installed: lost"], "remaining": lambda _self: ["Demo Tiles 1.1.0"]})()
            self.app.busy, self.app.closing, self.app.theme_run = True, True, run
            self.app.events.put(("error", OSError("the card is full")))
            self.app.poll()
        self.assertEqual(said.call_args.args[1], "the card is full\n\nThe theme Demo Gauge was not installed: lost\n\nThemes not installed: Demo Tiles 1.1.0.")
        self.app.closing = False

    def test_a_cancel_behind_a_failure_does_not_hide_it(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-gauge", version="0.9.0")
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.pick("Demo Tiles")
        real = themes.ThemeInstaller._write

        def full(installer, name, data):
            if name.endswith("preflight.lua"):
                self.app.stop.set()
                raise OSError("no room for it")
            real(installer, name, data)
        with patch("tkinter.messagebox.askyesno", return_value=True), patch("tkinter.messagebox.showerror") as said, patch.object(themes.ThemeInstaller, "_write", full):
            self.install()
        self.assertEqual(said.call_args.args[1], "The theme Demo Gauge was not installed: no room for it")
        self.assertIn("Cancelled. Not installed: Demo Tiles 1.1.0.", self.log())
        self.assertNotIn("Nothing was written", self.log())
        self.assertIn("Not finished: install it again", self.rows()[0][2], "the row says what is on the card now")

    def test_one_that_cannot_be_read_does_not_stop_the_others(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-gauge", version="0.9.0")
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        plain = CardStore.read

        def read(store, name):
            if name.endswith("demo-gauge/preflight.lua"):
                raise OSError("bad sector")
            return plain(store, name)
        with patch("tkinter.messagebox.askyesno", return_value=True) as asked, patch("tkinter.messagebox.showerror") as said, patch.object(CardStore, "read", read):
            self.install()  # the one alone
            asked.assert_not_called()
            self.assertEqual(said.call_args.args[1], "The theme Demo Gauge was not installed: bad sector")
            self.assertEqual((self.ticked(), str(self.app.install_button["state"])), (["Demo Gauge"], "normal"), "what is ticked and the button agree")
            self.pick("Demo Tiles")
            self.install()
            self.assertTrue(asked.call_args.args[1].startswith("Install theme Demo Tiles 1.1.0?"), "it is asked about those that can be installed")
        self.assertEqual(said.call_args.args[1], "The theme Demo Gauge was not installed: bad sector")
        self.assertEqual(self.ticked(), ["Demo Gauge"])
        self.assertTrue((Path(path) / NEW / "demo-tiles/init.lua").is_file())

    def test_on_a_development_build(self):
        """By the contract the card names, under one word, and installed with the texts of a release."""
        build = "0.3.0-master-0123456789ab"
        path = self.card({**CARD, **SUITE_ON_CARD, "SCRIPTS/RFSUITE/core/build.txt": "0123456789abcdef-" + build, "SCRIPTS/RFSUITE/core/widgets/dashboard/theme_api.lua": "local CONTRACT = 1\n"})
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.app.themes.suite(), dict(tag=None, version=build, contract=1, language="de"))
        self.assertEqual(self.words(), ["Dashboard themes (preview)", "Experimental", "There is no theme from the updater on this card.", "Add themes…"])
        self.assertEqual(self.further()[1][2:], ["Not compatible: needs a newer RFSuite than " + build], "and none that serves it is published")
        self.pick("Demo Tiles")
        with patch("tkinter.messagebox.askyesno", return_value=True):
            self.install()
        self.assertEqual(json.loads((Path(path) / NEW / "demo-tiles/installed.json").read_text(encoding="utf-8"))["suite"], build)
        # A build that is ticked is not on the card yet: its contract is not known before.
        with patch.object(self.app, "planned_suite", return_value=("master", "de", None)):
            self.app.availability()
            self.assertIsNone(self.app.themes.suite())
            self.assertEqual(self.words()[:3], ["Dashboard themes (preview)", "Experimental", "Install RFSuite master first, then choose the themes."])
            self.assertEqual(self.ticked(), [])

    def test_a_snapshot_is_not_the_release_of_the_same_number(self):
        """Both are in the list, with other texts; on the card nothing tells the one from the other."""
        path = self.card({**CARD, **SUITE_ON_CARD, "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 1\nM.MINOR = 0\nM.PATCH = 0\n"})
        both = copy.deepcopy(INDEX)
        table = both["themes"][2]["suites"]["snapshot/1.0.0"]["texts"]["de"]
        table.update({marker: "of the snapshot" for marker in table})
        self.answer = lambda url, limit: json.dumps(both).encode() if url.endswith("themes.json") else published(url, limit)
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        with patch.object(self.app, "planned_suite", return_value=("1.0.0", "de", "snapshot/1.0.0")):
            self.app.availability()  # as with any change of a tick
            self.assertEqual(self.app.themes.suite()["tag"], "snapshot/1.0.0")
            self.pick("Demo Tiles")
            with patch("tkinter.messagebox.askyesno", return_value=True), patch("tkinter.messagebox.showerror") as said:
                self.install()
            said.assert_not_called()
        self.assertIn("of the snapshot", (Path(path) / NEW / "demo-tiles/preflight.lua").read_text(encoding="utf-8"))
        self.assertEqual(json.loads((Path(path) / NEW / "demo-tiles/installed.json").read_text())["suite"], "snapshot/1.0.0")

    def test_the_window_goes_with_what_it_shows(self):
        self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        panel = self.app.themes
        for what in (panel.load, self.app.inspect, lambda: self.app.choose_tab("Ethos")):
            self.details("Demo Tiles")
            windows = panel.dialog.window, panel.further.window
            what()
            self.assertEqual((panel.dialog, panel.further), (None, None))
            self.assertFalse(any(window.winfo_exists() for window in windows))
            self.settle(lambda: panel.index is not None)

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
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.window()
        self.settle(lambda: len(at_once) == 4)
        limit = self.app.themes.loads
        self.app.language.set("Deutsch")
        self.app.change_language()  # the window is built anew while they are under way
        self.assertIs(self.app.themes.loads, limit)
        self.settle(lambda: self.app.themes.index is not None)
        self.details("More 7")
        self.app.themes.dialog.close()
        held.set()
        self.settle(lambda: not self.app.themes.waiting)
        self.assertEqual(max(most), 4)
        shown = [label for label in self.widgets(self.window().body, tk.Label) if str(label["background"]) == "#000000"]
        self.assertEqual((len(shown), [at for at, label in enumerate(shown) if not str(label["image"])]), (12, [3]), "all there but the one that could not be loaded")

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
            self.app.themes.load()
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
        self.assertEqual(sum(url.endswith("themes.json") for url in self.asked), 2, "the one that was lost and its second try")
        self.assertIn("Demo Tiles", [line[0] for line in self.further()])
        self.app.themes.index, self.app.themes.failure = None, "lost"
        self.app.language.set("English")
        self.app.change_language()
        self.assertEqual((self.app.themes.failure, self.app.themes.loading), ("lost", False), "nor after a failure: the pilot does")

    def installed_again(self, path, name):
        """An older version of it, whatever is there."""
        store = CardStore(path)
        themes.ThemeInstaller(EDGETX, POLICIES, store).install(INDEX, dict(THEMES[name], version="0.0.1"), suite(), prepared(THEMES[name]), themes.theme_question(EDGETX, store, name))

    def test_one_that_is_no_longer_offered(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles")
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[THEMES["demo-gauge"]])).encode()
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0", "No longer offered"]])
        self.click(self.app.themes.panel, "Demo Tiles")
        self.assertEqual((self.facts(), self.buttons()), ({"Version": ["1.1.0"]}, ["Remove"]))
        record = Path(path) / NEW / "demo-tiles" / "installed.json"
        record.write_text(record.read_text().replace('"installed"', '"installing"'))
        self.app.inspect()
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0", "Not finished | No longer offered"]])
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
            themes.ThemeInstaller(EDGETX, POLICIES, CardStore(path)).install(INDEX, TILES, suite(), prepared(), None)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.app.select_card(path)
        self.assertIn("The theme Demo Tiles is not finished.", self.log())
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0 | Example", "Not finished: install it again"]])
        self.click(self.app.themes.panel, "Demo Tiles")
        self.assertEqual(self.buttons(), ["Select", "Remove"])

    def test_without_a_list(self):
        def refuse(url, limit):
            raise HTTPError(url, 404, "Not Found", None, None)
        self.answer = refuse
        self.app.themes.load()
        self.settle(lambda: self.app.themes.failure)
        self.assertTrue(any(word.startswith("The list of themes could not be loaded") for word in self.words()))
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[], generatedAt="2026-01-02T12:00:00Z")).encode()
        self.app.themes.load()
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
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.assertEqual(self.rows(), [["Demo Tiles", "1.0.0 | Example", "Installed"]], "no update is offered")
        self.assertTrue(any(word.startswith("Not everything about RFSuite on the card could be read") for word in self.words()))
        self.click(self.app.themes.panel, "Demo Tiles")
        self.assertEqual(self.buttons(), ["Remove"])
        self.assertTrue(self.tick("Demo Gauge").instate(["disabled"]))

    def test_an_installation_the_pilot_has_not_seen_is_not_removed(self):
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles")
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.click(self.app.themes.panel, "Demo Tiles")
        self.installed(path, "demo-tiles", version="9.9.9")  # by another updater
        with patch("tkinter.messagebox.showerror") as said, patch("tkinter.messagebox.askyesno") as asked:
            self.press("Remove", "Demo Tiles")
        asked.assert_not_called()
        self.assertIn("folder has changed", said.call_args.args[1])
        self.assertEqual(self.rows(), [["Demo Tiles", "9.9.9 | Example", "Up to date"]], "it is shown now")

    def test_without_a_list_a_theme_can_still_be_removed(self):
        def refuse(url, limit):
            raise HTTPError(url, 404, "Not Found", None, None)
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", "demo-gauge")
        record = Path(path) / NEW / "demo-gauge" / "installed.json"
        record.write_text(record.read_text().replace('"installed"', '"installing"'))
        self.answer = refuse
        self.app.select_card(path)
        self.app.themes.load()
        self.settle(lambda: self.app.themes.failure)
        self.assertEqual(sorted(self.rows()), [["Demo Gauge", "0.9.2", "Not finished"], ["Demo Tiles", "1.1.0", "Installed"]])
        self.assertEqual([str(button["text"]) for button in self.app.themes.controls], ["Remove", "Remove"], "nothing to choose from")
        for name in ("Demo Tiles", "Demo Gauge"):
            self.click(self.app.themes.panel, name)
            self.assertNotIn("No longer offered", " ".join(self.words(self.page())), "nobody knows that")
            self.assertEqual((list(self.facts()), self.buttons()), (["Version"], ["Remove"]))
            with patch("tkinter.messagebox.askyesno", return_value=True):
                self.press("Remove", name)
                self.settle(lambda: not self.app.busy)
        self.assertEqual(self.rows(), [])
        self.assertFalse((Path(path) / NEW / "demo-tiles").exists())

    def test_the_card_after_a_failure(self):
        with patch("theme_panel.installed_themes", side_effect=OSError("bad sector")):
            self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.assertTrue(self.app.themes.unreadable)
        self.app.inspect()
        self.assertEqual((self.app.themes.unreadable, self.app.themes.installed is not None), ("", True), "read again with the card")

    def test_no_line_is_cut_off(self):
        longest = dict(TILES, name="W" * 24, version="123456.123456.123456", description="W" * 20 + " w" * 50, maintainers=["A-Name-As-Long-As-They-Can-Be-On-GitHub1", "Another-Example"], tested=["snapshot/0.2.1", "snapshot/0.2.0", "snapshot/0.1.9", "snapshot/0.1.8", "snapshot/0.1.7", "snapshot/0.1.6"],
                       about="W" * 60 + " w" * 270, changes=[dict(version="123456.123456.123456", text="W" * 40 + " w" * 80), dict(version="1.0.0", text="Older.")])
        other = dict(longest, id="demo-other", name="M" * 24)
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[longest, THEMES["demo-gauge"], other])).encode() if url.endswith("themes.json") else published(url.replace("demo-other", "demo-tiles"), limit)
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", version="123456.123456.123455")
        self.installed(path, "demo-gauge", version="0.9.0")
        self.app.select_card(path)
        self.app.themes.load()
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
        for code, texts in (("en", ("Update", "Remove", "Publisher", "Will be installed", "Add themes…")), ("de", ("Update", "Entfernen", "Herausgeber", "Vorgemerkt", "Weitere Themes…"))):
            self.app.language.set(i18n.languages[code])
            self.app.change_language()
            self.settle(lambda: self.app.themes.index is not None)
            if not self.app.themes.ticks.get("demo-other"):
                self.pick(other["name"])
            for size in ("900x700", "1100x880", "1400x900"):
                self.root.geometry(size)
                whole(self.app.themes.panel, {longest["name"], "123456.123456.123455 → 123456.123456.123456 | " + ", ".join(longest["maintainers"]), other["name"], *texts[:2], *texts[3:]}, f"{code}, {size}")
            whole(self.window().window, {other["name"], i18n.t("themes.addTitle"), i18n.t("themes.addHelp", button=i18n.t("packages.install"))}, f"{code}, the further ones")
            self.assertLess(self.app.themes.further.window.winfo_height(), 420, "no higher than what is in it")
            self.app.themes.close()
            self.details(longest["name"])
            whole(self.page(), {texts[2], longest["name"], longest["about"], longest["changes"][0]["text"], i18n.t("themes.newSince", version="123456.123456.123455")}, f"{code}, the details")
            self.assertNotIn("Older.", self.words(self.page()))
            line = next(label for label in self.widgets(self.page(), tk.ttk.Label) if str(label["text"]) == longest["description"])
            before = int(str(line["wraplength"]))
            mark = next(label for label in self.widgets(self.app.themes.panel, tk.Label) if str(label["text"]) == "Rotorflight").master
            for width, side in ((330, "top"), (1200, "left")):
                self.app.themes.lines.resized(width)
                self.assertEqual(mark.pack_info()["side"], side, "the mark goes below its line where that is too narrow, and back")
            self.app.themes.dialog.window.geometry("900x620")
            self.settle(lambda: int(str(line["wraplength"])) > max(800, before))  # a wider window, longer lines
            self.app.themes.dialog.close()

    def test_themes_that_cannot_be_read(self):
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        with patch("theme_panel.installed_themes", side_effect=OSError("bad sector")):
            self.app.select_card(self.card(dict(CARD, **SUITE_ON_CARD)))
        self.assertIn("The themes on the card could not be read: bad sector", self.words())
        self.details("Demo Tiles")
        self.assertIn("The themes on the card could not be read: bad sector", self.words(self.page()))
        self.assertEqual(self.buttons(), [])
        self.app.inspect()
        self.assertIsNone(self.app.themes.dialog, "it shows what no longer holds")
        self.details("Demo Tiles")
        self.assertEqual(self.buttons(), ["Select"], "read again, it is offered")

    def test_the_list_is_asked_for_again(self):
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[])).encode()
        with patch.object(self.app.catalog, "refresh", return_value=[]):
            self.app.refresh()
            self.settle(lambda: not self.app.busy and self.app.themes.index is not None)
        self.assertIn("There are no themes to install yet.", self.words())

    def test_an_old_card_is_told_why(self):
        self.app.themes.load()
        self.settle(lambda: self.app.themes.index is not None)

        def told(line):
            self.assertIn(line, self.words())
            self.assertTrue(self.tick("Demo Tiles").instate(["disabled"]) or not self.tick("Demo Tiles").winfo_manager())
            self.details("Demo Tiles")
            self.assertIn(line, self.words(self.page()), "in the details too, where the button would be")
            self.assertNotIn("Select", self.buttons())
            self.app.themes.close()
        told("Choose the radio card first to install a theme.")
        self.app.select_card(self.card(CARD))
        told("RFSuite for EdgeTX is not on the card. Tick it first, then a theme.")
        path = self.card(dict(CARD, **SUITE_ON_CARD))
        self.installed(path, "demo-tiles", version="1.0.0")
        (Path(path) / "SCRIPTS/RFSUITE/core/build.txt").write_text("0123456789abcdef-0.3.0-master-0123456789ab")
        self.app.select_card(path)
        told("There are no themes for RFSuite 0.3.0-master-0123456789ab: it is not a published version, or the list of themes does not know it yet.")
        self.assertEqual(self.rows(), [["Demo Tiles", "1.0.0 | Example", "Installed"]], "not \"Up to date\": nobody has looked for an update")


ETHOS_FILES = dict(WritingEthos.suite_files, **WritingEthos.files)
EXPERIMENTAL = "Experimental"


class EthosPanel(Themes):
    """Below RFSuite for Ethos: the same panel, from a list of its own."""
    def setUp(self):
        super().setUp()
        self.app.choose_tab("Ethos")

    def shown(self):
        return bool(self.app.themes.panel.winfo_manager())

    def choose(self, path):
        """The card, for the suite that is on it: an update of it, which is ticked by itself, would be another one."""
        self.app.select_card(path)
        row = self.app.themes.suite_row
        row.checked.set(False)
        row.ticked()

    def loaded(self):
        self.app.themes.load()
        self.settle(lambda: not self.app.themes.loading)

    def test_nothing_is_said_while_there_is_none_to_be_had(self):
        """As before there were any: no title, no line, nothing in the activity log."""
        def absent(url, limit):
            raise HTTPError(url, 404, "Not Found", None, None)

        def lost(url, limit):
            raise ConnectionResetError("lost")
        none = json.dumps(dict(INDEX, themes=[])).encode()
        old = json.dumps(dict(INDEX, suites=[dict(entry, contract=0) for entry in INDEX["suites"]])).encode()
        later = json.dumps(dict(INDEX, themes=[THEMES["demo-later"]])).encode()  # which needs a newer contract than any has
        wordless = json.dumps(dict(INDEX, themes=[dict(TILES, suites={tag: {"missing": ["widgets.x"]} for tag in TILES["suites"]})])).encode()
        for files in (None, ETHOS_FILES):
            for name, answer in (("no list", absent), ("no connection", lost), ("an empty list", lambda *_: none), ("no release that can show one", lambda *_: old),
                                 ("none that a release can show", lambda *_: later), ("none with all its texts", lambda *_: wordless)):
                with self.subTest(name, card=bool(files)), patch("core.RETRY_PAUSES", (0,)):
                    self.assertEqual(self.app.store is not None, files is not None and name != "no list")
                    if files:
                        self.app.select_card(self.card(files))
                    self.assertNotIn("theme", self.log().lower(), "nor when the card is read")
                    before, self.answer = (self.log(), self.app.status.get()), answer
                    self.app.themes.load()
                    self.assertFalse(self.shown(), "nor while it is loaded")
                    self.settle(lambda: not self.app.themes.loading)
                    self.assertFalse(self.shown())
                    self.assertEqual(self.app.themes.index is None, name in ("no list", "no connection"), "the others are lists as they should be")
                    self.assertEqual(((self.log(), self.app.status.get()), self.ticked()), (before, []))
                    self.app.render()
                    self.assertFalse(self.shown())
        self.answer = published
        self.loaded()
        self.assertTrue(self.shown(), "as soon as there is one")

    def test_a_theme_that_only_the_main_branch_can_show(self):
        """Said to those alone who have a development build, or have one ticked."""
        main = dict(TILES, contract=2, tested=[], suites=dict(master=TILES["suites"]["snapshot/0.3.0"]))
        self.answer = lambda url, limit: json.dumps(dict(INDEX, themes=[main], suites=[dict(entry, contract=0) for entry in INDEX["suites"]])).encode() if url.endswith(".json") else published(url, limit)
        contract = "scripts/rfsuite/widgets/dashboard/theme_contract.lua"
        self.choose(self.card(ETHOS_FILES))
        self.loaded()
        self.assertFalse(self.shown(), "a published suite")
        with patch.object(self.app, "planned_suite", return_value=("master", "en", None)):
            self.app.availability()
            self.assertEqual(self.words()[:3], ["Dashboard themes (preview)", EXPERIMENTAL, "Install RFSuite master first, then choose the themes."])
        self.app.availability()
        self.assertFalse(self.shown())
        path = self.card({**ETHOS_FILES, contract: "local CONTRACT = 2\n"})
        self.choose(path)
        self.assertEqual(self.app.themes.suite()["tag"], None)
        self.assertEqual(self.words(), ["Dashboard themes (preview)", EXPERIMENTAL, "There is no theme from the updater on this card.", "Add themes…"])
        self.further()
        self.details("Demo Tiles")
        self.assertNotIn("Tested with", self.facts(), "no release")

    def test_installed_and_removed_below_their_suite(self):
        path = self.card(ETHOS_FILES)
        self.choose(path)
        self.loaded()
        self.assertEqual([url for url in self.asked if url.endswith(".json")], [themes.ADDRESS + "themes-ethos.json"])
        self.assertEqual(self.words(), ["Dashboard themes (preview)", EXPERIMENTAL, "There is no theme from the updater on this card.", "Add themes…"])
        self.assertEqual(self.app.themes.panel.grid_info()["row"], self.app.themes.suite_row.border.grid_info()["row"] + 1)
        self.pick("Demo Tiles")
        with patch("tkinter.messagebox.askyesno", return_value=True) as question:
            self.install()
            self.assertIn("Install theme Demo Tiles 1.1.0 (demo-tiles)?", question.call_args.args[1])
            self.assertIn("Themes installed: Demo Tiles 1.1.0 (demo-tiles). Choose one on the radio in RFSuite: System > Settings > Dashboard > Themes.", self.log())
            self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0 | Example", "Up to date"]])
            self.assertEqual(json.loads((Path(path) / WritingEthos.new / "demo-tiles" / "installed.json").read_text())["language"], "de")
            self.assertTrue(all("/themes-ethos/" in url for url in self.asked if not url.endswith(".json")), "its files come from its own folder")
            self.press("Remove", "Demo Tiles")
            self.settle(lambda: not self.app.busy)
        self.assertEqual((self.rows(), self.ticked()), ([], []))
        self.assertFalse((Path(path) / WritingEthos.new / "demo-tiles").exists())

    def test_each_tab_has_its_own_list_and_ticks(self):
        edgetx = json.dumps(dict(INDEX, themes=[THEMES["demo-gauge"], TILES])).encode()
        self.answer = lambda url, limit: edgetx if url.endswith("/themes.json") else published(url, limit)
        for panel in self.app.panels.values():
            panel.load()
        self.settle(lambda: not any(panel.loading for panel in self.app.panels.values()))
        self.assertEqual([shown["name"] for shown in self.app.themes.themes()], ["Demo Gauge", "Demo Later", "Demo Tiles"])
        self.app.choose_tab("EdgeTX")
        self.assertEqual([shown["name"] for shown in self.app.themes.themes()], ["Demo Gauge", "Demo Tiles"])
        self.assertFalse(self.app.panels["Ethos"].panel.winfo_manager())
        self.assertNotIn(EXPERIMENTAL, self.words(), "those for EdgeTX are not called that")
        self.choose(self.card(ETHOS_FILES))  # which opens its tab
        self.assertTrue(self.shown())
        self.assertFalse(self.app.panels["EdgeTX"].panel.winfo_manager())
        self.pick("Demo Tiles")
        self.assertEqual((self.ticked(), self.app.panels["Ethos"].ticks, self.app.panels["EdgeTX"].ticks), (["Demo Tiles"], {"demo-tiles": True}, {}))
        self.app.choose_tab("EdgeTX")
        self.assertEqual(self.ticked(), [])
        self.app.choose_tab("Ethos")
        self.assertEqual(self.ticked(), ["Demo Tiles"])

    def test_a_suite_whose_language_nobody_knows_gets_no_theme(self):
        self.choose(self.card(dict(ETHOS_FILES, **{"scripts/rfsuite/audio/fr/beep.wav": "bip"})))
        self.loaded()
        self.assertIn("Not everything about RFSuite on the card could be read, for example its language.", self.words()[2])
        self.assertTrue(self.tick("Demo Tiles").instate(["disabled"]))
        self.app.select_card(self.card(WritingEthos.files))
        self.assertEqual(self.words()[1:3], [EXPERIMENTAL, "RFSuite for Ethos is not on the card. Tick it first, then a theme."])

    def test_what_is_installed_is_shown_without_a_list(self):
        def absent(url, limit):
            raise HTTPError(url, 404, "Not Found", None, None)
        path = self.card(ETHOS_FILES)
        self.installed(path, "demo-tiles")
        self.answer = absent
        self.app.select_card(path)
        self.loaded()
        self.assertEqual(self.rows(), [["Demo Tiles", "1.1.0", "Installed"]])
        with patch("tkinter.messagebox.askyesno", return_value=True):
            self.press("Remove", "Demo Tiles")
            self.settle(lambda: not self.app.busy)
        self.assertFalse(self.shown(), "and with the last one the panel goes")


if __name__ == "__main__":
    unittest.main()
