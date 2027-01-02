"""How many calls a recognition makes to the card (each costs time over a radio's USB storage), and
the Cancel button: an action stops after the current file or step, the same as on the web page.
The numbers before are those of 0.1.5 on the same cards; the tests hold the new numbers, never a
timing."""
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from core import Cancelled, CardStore, Catalogue, Installer, local_release, recognise
from self_test import CATALOGUE, EDGE_CARD, LUA, archive, populate
from test_apply_moves import CODE, ENTRY, PACKAGE, put

# The tree of a tester's EdgeTX card, as in the web page's tests (test/fixtures.mjs fieldCardFiles).
FIELD_CARD = {
    "RADIO/radio.yml": "board: tx15\nsemver: 2.12.6\n", "MODELS/model00.yml": "pilot model",
    "IMAGES/logo.png": "image", "LOGS/log.csv": "log", "SCREENSHOTS/shot.png": "shot",
    "THEMES/EdgeTX/theme.yml": "theme", "CROSSFIRE/crsf.bin": "crsf", "EEPROM/eeprom.bin": "eeprom",
    "FIRMWARE/fw.bin": "fw", "BACKUP/backup.bin": "backup", "DOCS/readme.txt": "docs",
    "edgetx.sdcard.version": "v2.12", "fonts.txt": "fonts",
    "SCRIPTS/TOOLS/rfsuite.lua": 'chunk = loadScript("/SCRIPTS/RFSUITE/core/main.lua")',
    "SCRIPTS/TOOLS/rf2.lua": "rf2 tool",
    **{f"SCRIPTS/TOOLS/other{i}.lua": "tool" for i in range(1, 7)},
    "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 1\n",
    "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "en"',
    "SCRIPTS/RFSUITE/core/build.txt": "059fe7cd\n", "SCRIPTS/RFSUITE/core/main.lua": "main",
    "SCRIPTS/RF2/rf2.lua": 'luaVersion = "2.3.0"',
    "SCRIPTS/FUNCTIONS/rfsbg.lua": "bg", "SCRIPTS/MIXES/mix.lua": "mix", "SCRIPTS/TELEMETRY/telem.lua": "telem",
    "SCRIPTS/WIZARD/wizard.lua": "wizard",
    "WIDGETS/rfsuite/app.lua": "widget", "WIDGETS/rfsuitesvc/app.lua": "service",
    "TEMPLATES/5.Rotorflight/Rotorflight.yml": "template", "SOUNDS/rf/beep.wav": "beep",
    "SOUNDS/rf/en/stat/alerts/esc.wav": "alert", "SOUNDS/en/system/hello.wav": "hello",
}
FIELD_ETHOS = {
    "sdcard.cpuid": "marker", "radio.bin": "radio",
    "scripts/rfsuite/main.lua": 'local version = {major = 2, minor = 3, revision = 0, suffix = ""}',
    "scripts/rfsuite/audio/en/beep.wav": "beep", "scripts/rfsuite/lib/code.lua": "code",
    "scripts/other/main.lua": "other", "models/model.bin": "model", "bitmaps/logo.bmp": "logo", "audio/en/beep.wav": "beep",
}


def _counted(name):
    def method(self, *args, **kwargs):
        if not self.inner:
            self.calls[name] = self.calls.get(name, 0) + 1
        self.inner += 1
        try:
            return getattr(CardStore, name)(self, *args, **kwargs)
        finally:
            self.inner -= 1
    return method


class CountingStore(CardStore):
    """Counts the calls recognition makes; the store's calls to itself are not counted."""
    def __init__(self, root):
        super().__init__(root)
        self.calls, self.inner = {}, 0

    kind, list, entries, read, size = (_counted(name) for name in ("kind", "list", "entries", "read", "size"))


# What a development build of the Lua Scripts writes into its folder.
RECORD = {"format": 1, "layout": "rf2", "repository": "rotorflight/rotorflight-lua-scripts", "branch": "master", "commit": "a" * 40,
          "builder": "rf-development-1", "version": "2.3.0-master-aaaaaaaaaaaa", "language": "en"}


class CardCalls(unittest.TestCase):
    def card(self, files):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        put(Path(temp.name), files)
        return CountingStore(temp.name)

    def test_an_edgetx_card_is_read_from_three_listings_without_probing_ethos_markers(self):
        store = self.card(FIELD_CARD)
        info = recognise(store)
        self.assertEqual((info["system"], info["board"], info["firmware"], info["storage"]), ("EdgeTX", "tx15", "2.12.6", None))
        self.assertEqual(info["packages"], {"edgetx-suite": ("0.3.1", "en"), "lua-scripts": ("2.3.0", "all")})
        # 0.1.5: 28 calls (17 lookups, 11 reads); now the root, SCRIPTS and SCRIPTS/TOOLS are listed
        # and only files that are there are read.
        self.assertEqual(store.calls, {"entries": 3, "read": 8})
        self.assertNotIn("kind", store.calls, "no name is looked up on its own: no Ethos marker, no layout as a file and a folder")

    def test_a_suite_with_a_fourth_number_or_a_candidate_is_read_as_such(self):
        lines = "M.MAJOR = 2\nM.MINOR = 4\nM.PATCH = 0\n"
        for more, version in (("M.SUITE_PATCH = 1\nM.RC = 0\n", "2.4.0.1"), ("M.SUITE_PATCH = 0\nM.RC = 1\n", "2.4.0-RC1")):
            info = recognise(self.card({**FIELD_CARD, "SCRIPTS/RFSUITE/core/lib/version.lua": lines + more}))
            self.assertEqual(info["packages"]["edgetx-suite"], (version, "en"))

    def test_an_ethos_card_is_read_from_two_listings(self):
        store = self.card(FIELD_ETHOS)
        info = recognise(store)
        self.assertEqual((info["system"], info["storage"]), ("Ethos", "sdcard"))
        self.assertEqual(info["packages"], {"ethos-suite": ("2.3.0", "en")})
        # 0.1.5: 17 calls (13 lookups, 1 listing, 3 reads).
        self.assertEqual(store.calls, {"entries": 2, "read": 3, "list": 1})

    def test_an_empty_version_file_is_not_an_unreadable_one(self):
        store = self.card({**FIELD_CARD, "SCRIPTS/RF2/rf2.lua": "", "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.2.0"'})
        self.assertEqual(recognise(store)["packages"]["lua-scripts"], ("2.2.0", "all"))

    def test_what_describes_a_package_does_not_stop_the_recognition(self):
        """After it comes the search for an unfinished installation. A file that is there and cannot be
        read still says that the package is there; a folder of that name says nothing (test/card-calls.mjs)."""
        older = {"SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.2.0"'}
        without = {name: text for name, text in FIELD_CARD.items() if name != "SCRIPTS/RF2/rf2.lua"}
        core, scripts, suite = "SCRIPTS/RFSUITE/core/", "lua-scripts", "edgetx-suite"
        for files, path, package, unreadable, folder in (
                ({**FIELD_CARD, "SCRIPTS/RF2/rf2.lua": "rf2 = {}", "SCRIPTS/RF2/ui.lua": "ui"}, "SCRIPTS/RF2/ui.lua", scripts, ("unknown", "all"), ("unknown", "all")),
                # Without an rf2.lua only a ui.lua that names a version is an installed package.
                ({**without, "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.0"'}, "SCRIPTS/RF2/ui.lua", scripts, None, None),
                (FIELD_CARD, "SCRIPTS/RF2/rf2.lua", scripts, ("unknown", "all"), None),
                ({**FIELD_CARD, **older}, "SCRIPTS/RF2/rf2.lua", scripts, ("unknown", "all"), ("2.2.0", "all")),
                (FIELD_CARD, core + "lib/version.lua", suite, ("unknown", "en"), None),
                (FIELD_CARD, core + "lib/system_locale.lua", suite, ("0.3.1", None), ("0.3.1", None)),
                ({**FIELD_CARD, core + "rotorflight-build.json": "{}"}, core + "rotorflight-build.json", suite, ("0.3.1", "en"), ("0.3.1", "en")),
                (FIELD_CARD, "SCRIPTS/TOOLS/rfsuite.lua", suite, ("0.3.1", "en"), ("0.3.1", "en")),
                (FIELD_ETHOS, "scripts/rfsuite/main.lua", "ethos-suite", ("unknown", "en"), None)):
            uncertain = {package} if path.endswith(("system_locale.lua", "rotorflight-build.json")) else set()
            with self.subTest(path, older="SCRIPTS/RF2/ui.lua" in files):
                store = self.card(files)
                plain, lookup = store.read, store.kind

                def read(name, error=OSError("not readable")):
                    if name == path:
                        raise error
                    return plain(name)
                with patch.object(store, "read", read):
                    info = recognise(store)
                    self.assertEqual((info["packages"].get(package), info["uncertain"]), (unreadable, uncertain), "there, but not readable")
                    # The card is pulled out during that read: its name is not found any more, or no lookup works.
                    with patch.object(store, "kind", lambda name: read(name) if name == path else lookup(name)), self.assertRaises(OSError):
                        recognise(store)
                    with patch.object(store, "kind", lambda name: None if name == path else lookup(name)), self.assertRaises(OSError):
                        recognise(store)
                with patch.object(store, "read", lambda name: read(name, Cancelled("Checking the card", False))), self.assertRaises(Cancelled):
                    recognise(store)
                store = self.card({**{name: text for name, text in files.items() if name != path}, path + "/own.txt": "the pilot's"})
                info = recognise(store)
                self.assertEqual((info["packages"].get(package), info["uncertain"]), (folder, set()), "a folder of that name")
                named = {scripts: "SCRIPTS/RF2", suite: "SCRIPTS/RFSUITE/core", "ethos-suite": "scripts/rfsuite"}[package]
                self.assertEqual(named in info["leftovers"], not folder, "what is not installed is named as left over")

    def test_previous_code_is_named_as_on_the_web_page(self):
        """The rule of recogniseCard in src/recognise.ts."""
        core, tools, oldest = "SCRIPTS/RFSUITE/core", "SCRIPTS/TOOLS/rfsuite-core", "SCRIPTS/TOOLS/rfsuite"
        version = {"/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 0\n"}
        older = {tools + name: text for name, text in version.items()}
        for name, files, expected in (
                ("nothing old", FIELD_CARD, []),
                ("an older suite beside the one that runs", {**FIELD_CARD, **older}, [tools]),
                ("the entry starts the older one", {**FIELD_CARD, **older, "SCRIPTS/TOOLS/rfsuite.lua": f'loadScript("/{tools}/main.lua")'}, [core]),
                ("a folder without a version", {**FIELD_CARD, oldest + "/readme.txt": "old"}, [oldest]),
                ("the new folder without a version", {"RADIO/radio.yml": "board: tx15\n", core + "/notes.txt": "old", oldest + "/readme.txt": "old"}, [core, oldest]),
                ("scripts without a version", {"RADIO/radio.yml": "board: tx15\n", "SCRIPTS/RF2/notes.txt": "old"}, ["SCRIPTS/RF2"]),
                ("a build record alone", {"RADIO/radio.yml": "board: tx15\n", "SCRIPTS/RF2/rotorflight-build.json": json.dumps(RECORD)}, ["SCRIPTS/RF2"]),
                ("nothing old on Ethos", FIELD_ETHOS, []),
                ("a folder without the suite on Ethos", {"sdcard.cpuid": "", "scripts/rfsuite/notes.txt": "old"}, ["scripts/rfsuite"]),
                ("a build record alone on Ethos", {"sdcard.cpuid": "", "scripts/rfsuite/rotorflight-build.json": json.dumps(dict(RECORD, layout="ethos-source",
                 repository="rotorflight/rotorflight-lua-ethos-suite"))}, ["scripts/rfsuite"])):
            with self.subTest(name):
                info = recognise(self.card(files))
                self.assertEqual(info["leftovers"], expected)
                if "record" in name:
                    self.assertEqual(info["packages"], {}, "it names the build of a package that is there")

    def test_an_early_build_whose_version_file_cannot_be_read_is_known_by_its_record(self):
        store = self.card({"RADIO/radio.yml": "board: tx15\n", "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.2.0-master-aaaaaaaaaaaa"',
                           "SCRIPTS/RF2/rotorflight-build.json": json.dumps(dict(RECORD, layout="rf2-legacy", version="2.2.0-master-aaaaaaaaaaaa"))})
        plain, readable = store.read, {"ui.lua": False, "rotorflight-build.json": True}

        def read(path):
            if not readable.get(path.rsplit("/", 1)[-1], True):
                raise OSError("not readable")
            return plain(path)
        with patch.object(store, "read", read):
            info = recognise(store)
            self.assertEqual((info["packages"], info["leftovers"]), ({"lua-scripts": ("2.2.0-master-aaaaaaaaaaaa", "en")}, []))
            readable["rotorflight-build.json"] = False
            info = recognise(store)
            self.assertEqual((info["packages"], info["uncertain"], info["leftovers"]), ({}, set(), ["SCRIPTS/RF2"]), "without it nothing says so")

    def test_a_ui_lua_that_names_no_version_is_no_installed_package_without_an_rf2_lua(self):
        store = self.card({**{name: text for name, text in FIELD_CARD.items() if name != "SCRIPTS/RF2/rf2.lua"}, "SCRIPTS/RF2/ui.lua": "-- the pilot's own"})
        self.assertNotIn("lua-scripts", recognise(store)["packages"])

    def test_whatever_keeps_the_theme_contract_from_being_read_the_card_is_recognised_as_without_it(self):
        for files, path, package in ((FIELD_CARD, "SCRIPTS/RFSUITE/core/widgets/dashboard/theme_api.lua", "edgetx-suite"), (FIELD_ETHOS, "scripts/rfsuite/widgets/dashboard/theme_contract.lua", "ethos-suite")):
            without, store = recognise(self.card(files)), self.card({**files, path: "local CONTRACT = 2\n"})
            self.assertEqual((without["contracts"], recognise(store)["contracts"]), ({package: 0}, {package: 2}))
            read, kind = store.read, store.kind

            def fails(name, plain, *rest):
                if name == path:
                    raise OSError("bad sector")
                return plain(name, *rest)
            with patch.object(store, "read", lambda name, *rest: fails(name, read, *rest)):
                self.assertEqual(recognise(store), without)
                with patch.object(store, "kind", lambda name, *rest: fails(name, kind, *rest)):
                    self.assertEqual(recognise(store), without)

    def test_rotorflight_1_on_the_card_is_no_installed_package(self):
        record = json.dumps(dict(format=1, repository="rotorflight/rotorflight-lua-scripts", branch="RF-1.0.x", commit="b" * 40, builder="rf-development-1",
                                 layout="rf1", language="all", version="1.0-RF-1.0.x-" + "b" * 12))
        old = {"SCRIPTS/TOOLS/rf.lua": "rf tool", "SCRIPTS/RF/ui.lua": "ui", "SCRIPTS/RF/rotorflight-build.json": record}
        without = {name: text for name, text in FIELD_CARD.items() if "rf2" not in name.lower()}
        for files, installed in (({**without, **old}, None), ({**FIELD_CARD, **old}, ("2.3.0", "all"))):
            store = self.card(files)
            self.assertEqual(recognise(store)["packages"].get("lua-scripts"), installed)
            self.assertEqual(store.calls["read"], 8 if installed else 6, "nothing of it is read")

    def test_with_two_suites_an_entry_that_cannot_be_read_leaves_uncertain_which_one_runs(self):
        store = self.card({**FIELD_CARD, "SCRIPTS/TOOLS/rfsuite-core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1\n"})
        self.assertEqual(recognise(store)["uncertain"], set())
        plain = store.read

        def read(name):
            if name == "SCRIPTS/TOOLS/rfsuite.lua":
                raise OSError("not readable")
            return plain(name)
        with patch.object(store, "read", read):
            self.assertEqual(recognise(store)["uncertain"], {"edgetx-suite"})

    def test_the_language_of_an_ethos_suite_is_the_folder_beside_english(self):
        """The folders below audio/ of the published packages: English ones hold en, the others en and their
        own; 2.2.0 was one package with six. The cases of test/card-calls.mjs."""
        others = {name: text for name, text in FIELD_ETHOS.items() if "rfsuite/audio" not in name}
        for folders, language in (("en", "en"), ("de", "de"), ("de en", "de"), ("en pt-br", "pt-br"), ("de fr", None), ("de en fr", None), ("", None)):
            with self.subTest(folders):
                info = recognise(self.card({**others, "scripts/rfsuite/audio/alarm.wav": "alarm",
                                            **{f"scripts/rfsuite/audio/{name}/beep.wav": "beep" for name in folders.split()}}))
                self.assertEqual((info["packages"], info["uncertain"]), ({"ethos-suite": ("2.3.0", language)}, set()))

    def test_an_ethos_suite_installed_in_another_language_leaves_no_folder_of_the_one_before(self):
        def package(*languages):
            return archive({"main.lua": FIELD_ETHOS["scripts/rfsuite/main.lua"], **{f"audio/{name}/beep.wav": "beep " + name for name in languages}})
        store = self.card({name: text for name, text in FIELD_ETHOS.items() if not name.startswith("scripts/rfsuite")})
        for languages, language in ((("en", "de"), "de"), (("en", "fr"), "fr"), (("en",), "en")):
            data = package(*languages)
            Installer(Catalogue(CATALOGUE).policies, store).install(local_release("ethos-suite", "local.zip", data), data)
            self.assertEqual(recognise(store)["packages"]["ethos-suite"], ("2.3.0", language))
            self.assertEqual(sorted(name for name, _ in store.list("scripts/rfsuite/audio")), sorted(languages))

    def test_an_ethos_suite_whose_audio_folder_cannot_be_listed_has_an_uncertain_language(self):
        store = self.card(FIELD_ETHOS)
        plain = store.list

        def listing(name):
            if name == "scripts/rfsuite/audio":
                raise OSError("not readable")
            return plain(name)
        with patch.object(store, "list", listing):
            info = recognise(store)
        self.assertEqual((info["packages"], info["uncertain"]), ({"ethos-suite": ("2.3.0", None)}, {"ethos-suite"}))

    def test_an_ethos_suite_whose_audio_folder_is_a_file_names_no_language(self):
        store = self.card({**{name: text for name, text in FIELD_ETHOS.items() if "rfsuite/audio" not in name}, "scripts/rfsuite/audio": "a file"})
        self.assertEqual(recognise(store)["packages"], {"ethos-suite": ("2.3.0", None)})

    def test_before_an_installation_the_card_is_checked_once_and_only_for_its_system(self):
        store = self.card(FIELD_CARD)
        checks = []

        def progress(phase, done, _total, _detail):
            if phase == "Checking the card":
                checks.append((done, dict(store.calls)))
        data = archive(PACKAGE)
        Installer(Catalogue(CATALOGUE).policies, store, progress).install(local_release("edgetx-suite", "local.zip", data), data)
        self.assertEqual(checks, [(0, {}), (1, {"entries": 1, "read": 1})])

    def test_older_layouts_are_still_read_where_the_listing_shows_them(self):
        store = self.card(dict(FIELD_CARD, **{
            "SCRIPTS/TOOLS/rfsuite.lua": 'loadScript("/SCRIPTS/TOOLS/rfsuite-core/main.lua")',
            "SCRIPTS/TOOLS/rfsuite-core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1\n"}))
        self.assertEqual(recognise(store)["packages"]["edgetx-suite"], ("0.2.1", None))


class Cancel(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        populate(self.root, EDGE_CARD)
        self.store = CardStore(self.root)
        self.policies = Catalogue(CATALOGUE).policies
        self.data = archive(PACKAGE)
        self.release = local_release("edgetx-suite", "local.zip", self.data)

    def tearDown(self):
        self.temp.cleanup()

    def installer_cancelled_at(self, phase, done):
        stop = threading.Event()
        after = []

        def progress(at, count, _total, _detail):
            if stop.is_set():
                after.append(at)
            elif at == phase and count == done:
                stop.set()
        return Installer(self.policies, self.store, progress, stop), after

    def test_cancelled_while_the_card_is_checked_writes_nothing(self):
        stop = threading.Event()
        stop.set()
        with self.assertRaises(Cancelled) as raised:
            Installer(self.policies, self.store, stop=stop).install(self.release, self.data)
        self.assertEqual((raised.exception.phase, raised.exception.written), ("Checking the card", False))
        self.assertIsNone(self.store.kind("RFUPDATE"))

    def test_cancelled_before_staging_leaves_nothing_on_the_card(self):
        installer, _ = self.installer_cancelled_at("Comparing with the card", 2)
        with self.assertRaises(Cancelled) as raised:
            installer.install(self.release, self.data)
        self.assertEqual((raised.exception.phase, raised.exception.written), ("Comparing with the card", False))
        self.assertIsNone(self.store.kind("RFUPDATE"))

    def test_cancelled_during_staging_stops_after_the_file_and_resumes(self):
        installer, after = self.installer_cancelled_at("Staging package", 2)
        with self.assertRaises(Cancelled) as raised:
            installer.install(self.release, self.data)
        self.assertEqual((raised.exception.phase, raised.exception.written), ("Staging package", True))
        self.assertEqual(after, [], "nothing more is done once the current file is")
        self.assertEqual(Installer(self.policies, self.store).pending()["phase"], "staging")
        Installer(self.policies, self.store).resume(self.data)
        for path in CODE + [ENTRY]:
            self.assertEqual(self.store.read(path), PACKAGE[path].encode(), path)
        self.assertIsNone(self.store.kind("RFUPDATE"))

    def test_cancel_as_the_last_step_ends_is_a_finished_installation(self):
        installer, _ = self.installer_cancelled_at("Installation complete", 1)
        installer.install(self.release, self.data)
        self.assertIsNone(self.store.kind("RFUPDATE"))

    def test_cancelled_before_the_second_package_is_written_says_so(self):
        """The window installs several packages with one Installer."""
        stop, checks = threading.Event(), []

        def progress(phase, done, _total, _detail):
            if phase == "Checking the card" and done == 0:
                checks.append(phase)
                if len(checks) == 2:
                    stop.set()
        installer = Installer(self.policies, self.store, progress, stop)
        installer.install(self.release, self.data)
        lua = archive(LUA)
        with self.assertRaises(Cancelled) as raised:
            installer.install(local_release("lua-scripts", "lua.zip", lua), lua)
        self.assertFalse(raised.exception.written)
        self.assertIsNone(self.store.kind("RFUPDATE"))

    def test_a_discard_that_has_begun_to_remove_files_runs_to_its_end(self):
        installer, _ = self.installer_cancelled_at("Staging package", 3)
        with self.assertRaises(Cancelled):
            installer.install(self.release, self.data)
        installer, _ = self.installer_cancelled_at("Removing temporary files", 0)
        stop = installer.stop
        installer.cancel()
        self.assertTrue(stop.is_set())
        self.assertIsNone(self.store.kind("RFUPDATE"))

    def test_cancelled_while_applying_resumes_without_the_zip(self):
        installer, _ = self.installer_cancelled_at("Installing code and resources", 1)
        with self.assertRaises(Cancelled) as raised:
            installer.install(self.release, self.data)
        self.assertEqual((raised.exception.phase, raised.exception.written), ("Installing code and resources", True))
        self.assertEqual(Installer(self.policies, self.store).pending()["phase"], "applying")
        Installer(self.policies, self.store).resume()
        for path in CODE + [ENTRY]:
            self.assertEqual(self.store.read(path), PACKAGE[path].encode(), path)
        self.assertEqual(self.store.read("SCRIPTS/RFSUITE/user/preferences.ini"), b"pilot settings")


if __name__ == "__main__":
    unittest.main(verbosity=2)
