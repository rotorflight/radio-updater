"""The build step that publishes the dashboard themes (tools/theme_index.py), on the fixture themes in
test/themes. test/themes/themes.json is what it makes of them, and what the tests of the page and of the
app start from; `python standalone/test_theme_index.py --write` makes it again."""
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
import zipfile
import zlib

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "test" / "themes"
sys.path.insert(0, str(ROOT / "tools"))
import theme_index  # noqa: E402
import themes  # noqa: E402

COMMIT = "f" * 40
NOW = datetime(2026, 12, 26, 12, 0, tzinfo=timezone.utc)
EDGETX, ETHOS = theme_index.SOURCES


def repository():
    base = FIXTURE / "repository"
    return {path.relative_to(base).as_posix(): path.read_bytes() for path in base.rglob("*") if path.is_file()}


def suites():
    tables = {name: theme_index.load_table((FIXTURE / "suite" / f"{name}.lua").read_bytes()) for name in ("en", "de")}
    return [dict(tag="release/1.0.0", contract=1, tables=tables), dict(tag="snapshot/1.0.0", contract=1, tables=tables),
            dict(tag="snapshot/0.3.0", contract=1, tables=tables),
            dict(tag="snapshot/0.2.1", contract=0, tables={})]


def built(change=None, releases=None):
    files = repository()
    if change:
        change(files)
    return theme_index.build(EDGETX, files, COMMIT, suites() if releases is None else releases, NOW)


TILES = "themes/demo-tiles/"


class ThemeIndex(unittest.TestCase):
    def test_the_fixture_is_what_the_build_makes_of_the_themes(self):
        index, output, left_out = built()
        self.assertEqual(json.loads((FIXTURE / "themes.json").read_text(encoding="utf-8")), index,
                         "run python standalone/test_theme_index.py --write")
        self.assertEqual(left_out, [])
        self.assertEqual([theme["id"] for theme in index["themes"]], ["demo-gauge", "demo-later", "demo-tiles"])
        self.assertEqual(output[f"themes/{COMMIT}/demo-tiles/radio/init.lua"], repository()[TILES + "radio/init.lua"], "published as it is")
        self.assertFalse([path for path in output if "i18n" in path or "theme.json" in path], "only what the apps load")

    def test_the_texts_of_the_suite_and_of_the_theme(self):
        theme = {entry["id"]: entry for entry in built()[0]["themes"]}
        texts = theme["demo-tiles"]["suites"]["snapshot/0.3.0"]
        self.assertEqual(texts["partly"], [])
        self.assertEqual(texts["texts"]["de"]["@i18n(widgets.dashboard.voltage):upper()@"], "SPANNUNG")
        self.assertEqual(texts["texts"]["de"]["@i18n(theme.signal):upper()@"], "EMPFANG AUSSEN", "capitals as Python makes them")
        self.assertEqual(texts["texts"]["de"]["@i18n(theme.battery_tile)@"], 'Kachel \\"Akku\\"', "escaped for a Lua string")
        gauge = theme["demo-gauge"]["suites"]["snapshot/0.3.0"]
        self.assertEqual(gauge["partly"], ["de"])
        self.assertEqual(gauge["texts"]["de"], {"@i18n(theme.headspeed)@": "Headspeed", "@i18n( widgets.dashboard.rpm )@": "U/min"},
                         "a text missing in German is the English one, the others stay German")
        self.assertEqual(set(theme["demo-later"]["suites"]), {"release/1.0.0", "snapshot/1.0.0", "snapshot/0.3.0"}, "a release with an older contract has texts for it, one without a contract has none")

    def test_a_theme_for_a_newer_contract_gets_the_texts_of_the_first_release_that_has_it(self):
        def change(files):
            files["themes/demo-later/radio/preflight.lua"] += b'-- "@i18n(widgets.dashboard.new_key)@"\n'

        def later(releases):
            index, _, left_out = built(change, releases)
            return next(theme for theme in index["themes"] if theme["id"] == "demo-later")["suites"], left_out
        old = suites()
        found, left_out = later(old)
        self.assertEqual(found["snapshot/0.3.0"], {"missing": ["widgets.dashboard.new_key"]}, "none is published yet, and the older ones have not all its texts")
        self.assertIn("demo-later for snapshot/0.3.0: texts the release has not: widgets.dashboard.new_key", left_out)

        def tables(text):
            return {name: {**table, "widgets": {**table["widgets"], "dashboard": {**table["widgets"]["dashboard"], "new_key": text}}} for name, table in old[0]["tables"].items()}
        found, left_out = later([dict(tag="release/2.0.0", contract=3, tables=tables("later")), dict(tag="snapshot/1.1.0", contract=2, tables=tables("first")), *old])
        self.assertEqual({tag: entry["texts"]["en"]["@i18n(widgets.dashboard.new_key)@"] for tag, entry in found.items()},
                         {"release/2.0.0": "later", "snapshot/1.1.0": "first", "release/1.0.0": "first", "snapshot/1.0.0": "first", "snapshot/0.3.0": "first"})
        self.assertFalse([line for line in left_out if line.startswith("demo-later")])
        later_only = [dict(tag="release/4.0.0", contract=4, contractFrom=3, tables=tables("no longer")), dict(tag="release/2.0.0", contract=3, contractFrom=1, tables=tables("serves it")), *old]
        self.assertEqual(later(later_only)[0]["snapshot/0.3.0"]["texts"]["en"]["@i18n(widgets.dashboard.new_key)@"], "serves it")
        self.assertEqual(later([later_only[0], *old])[0]["snapshot/0.3.0"], {"missing": ["widgets.dashboard.new_key"]}, "none that serves it is published")
        self.assertEqual(built(change, later_only)[0]["suites"][:3], [dict(tag="release/4.0.0", contract=4, contractFrom=3), dict(tag="release/2.0.0", contract=3, contractFrom=1), dict(tag="release/1.0.0", contract=1)])

    def test_a_theme_tested_on_the_suites_main_branch(self):
        """It has the texts of that branch alone, under that name, and no release is named as tested."""
        def change(files, contract=3):
            files[TILES + "theme.json"] = json.dumps(dict(json.loads(files[TILES + "theme.json"]), contract=contract, suite={"tested": ["master"]})).encode()
            files[TILES + "radio/preflight.lua"] += b'-- "@i18n(widgets.dashboard.new_key)@"\n'
        tables = {name: {**table, "widgets": {**table["widgets"], "dashboard": {**table["widgets"]["dashboard"], "new_key": "new"}}} for name, table in suites()[0]["tables"].items()}
        asked = []

        def branch(contract=3):
            def main():
                asked.append(contract)
                return dict(tag="master", contract=contract, tables=tables)
            return main

        def build(change, main):
            files = repository()
            change(files)
            return theme_index.build(EDGETX, files, COMMIT, suites(), NOW, main)
        index, output, left_out = build(change, branch())
        tiles = next(theme for theme in index["themes"] if theme["id"] == "demo-tiles")
        self.assertEqual((tiles["tested"], tiles["contract"]), ([], 3))
        self.assertEqual(tiles["suites"]["master"]["texts"]["de"]["@i18n(widgets.dashboard.new_key)@"], "new")
        self.assertEqual(set(tiles["suites"]), {"master"}, "on a published release it is not offered, also not behind a warning")
        self.assertEqual(index["suites"], built()[0]["suites"], "it is no release")
        self.assertIn(f"themes/{COMMIT}/demo-tiles/radio/init.lua", output)
        self.assertEqual([theme for theme in index["themes"] if theme["id"] != "demo-tiles"], [theme for theme in built()[0]["themes"] if theme["id"] != "demo-tiles"], "the others are as they were")
        self.assertEqual(asked, [3], "read once")
        # The branch has not what it needs: that theme alone is left out.
        index, _, left_out = build(change, branch(2))
        self.assertEqual([theme["id"] for theme in index["themes"]], ["demo-gauge", "demo-later"])
        self.assertIn("demo-tiles: the suite's main branch has version 2 of the theme contract, the theme needs 3", left_out)
        # It cannot be read: nothing is made, and the caller keeps the last list.
        def lost():
            raise ValueError("Unexpected commit.")
        with self.assertRaisesRegex(ValueError, "Unexpected commit"):
            build(change, lost)
        # No theme says so, or only one that cannot be read: it is not asked for, and the list is the same to the byte.
        asked.clear()
        self.assertEqual(json.dumps(build(lambda files: None, branch())[0]), json.dumps(built()[0]))
        build(lambda files: files.__setitem__(TILES + "theme.json", b"{"), branch())
        self.assertEqual(asked, [])

    def test_a_text_is_escaped_after_its_capitals(self):
        self.assertEqual(theme_index.lua_text('a\\b "c"\nstraße', True, None, True, EDGETX.turned), 'A\\\\B \\"C\\"\\nSTRASSE')
        self.assertEqual(theme_index.lua_text("a\\nb", False, None, False, EDGETX.turned), "a\\nb", "a text of the suite as its own build puts it in")

    def test_a_text_the_release_has_not(self):
        def change(files):
            files[TILES + "radio/preflight.lua"] += b'-- "@i18n(widgets.dashboard.new_key)@"\n'
        index, _, left_out = built(change)
        tiles = next(theme for theme in index["themes"] if theme["id"] == "demo-tiles")
        self.assertEqual(tiles["suites"]["snapshot/0.3.0"], {"missing": ["widgets.dashboard.new_key"]})
        self.assertIn("demo-tiles for snapshot/0.3.0: texts the release has not: widgets.dashboard.new_key", left_out)

    def test_each_broken_rule_leaves_that_theme_out_and_names_it(self):
        def manifest(**values):
            def change(files):
                files[TILES + "theme.json"] = json.dumps(dict(json.loads(files[TILES + "theme.json"]), **values)).encode()
            return change

        def put(path, data):
            return lambda files: files.__setitem__(TILES + path, data)

        def drop(path):
            return lambda files: files.pop(TILES + path)
        png = repository()[TILES + "screenshots/preflight.png"]
        head = b"IHDR" + struct.pack(">II", 30000, 30000) + png[24:29]
        wide = png[:12] + head + struct.pack(">I", zlib.crc32(head)) + png[33:]
        cases = {
            "theme.json: schema": manifest(schema=2), "theme.json: id": manifest(id="other"), "theme.json: contract": manifest(contract=True),
            "theme.json: name": manifest(name="a\nb"), "theme.json: version": manifest(version="1.0"), "theme.json: version ": manifest(version="٢.٠.٠"), "theme.json: status": manifest(status="new"),
            "theme.json: maintainers": manifest(maintainers=["a b"]), "theme.json: suite.tested": manifest(suite={"tested": ["master", "snapshot/0.3.0"]}), "theme.json: suite.tested ": manifest(suite={"tested": ["main"]}), "theme.json: suite.tested  ": manifest(suite={"tested": []}),
            "theme.json: resolutions": manifest(resolutions=[]), "theme.json: description": manifest(description=""),
            "theme.json: the key 'a' stands twice": put("theme.json", b'{"a": 1, "a": 2}'),
            "theme.json cannot be read": put("theme.json", b"{"), "theme.json is missing": drop("theme.json"),
            "radio/init.lua is missing": drop("radio/init.lua"), "radio/tiles.luac is neither a Lua file nor a PNG": put("radio/tiles.luac", b"x"),
            "radio/installed.json is neither": put("radio/installed.json", b"{}"), "radio/installed.json/a.lua has a name": put("radio/installed.json/a.lua", b""),
            "radio/Init.lua.crswap/a.lua has a name": put("radio/Init.lua.crswap/a.lua", b""), "radio/installed.json.crswap/a.png has a name": put("radio/installed.json.crswap/a.png", b""),
            "radio/._init.lua has a name": put("radio/._init.lua", b""), "radio/.DS_Store/a.lua has a name": put("radio/.DS_Store/a.lua", b""),
            "radio/help.html is neither": put("radio/help.html", b"<script>alert(1)</script>"), "radio/a.svg is neither": put("radio/a.svg", b"<svg/>"),
            "theme.json cannot be read: 'utf-8'": put("theme.json", b'{"name": "\\ud800"}'), "theme.json cannot be read: ": put("theme.json", b"[" * 200000),
            "radio/a.lua has a translation marker outside a double-quoted string": put("radio/a.lua", b"a = '@i18n(theme.signal)@'"),
            "radio/b.lua has a translation marker outside a double-quoted string": put("radio/b.lua", b'a = [[ "@i18n(theme.signal)@" ]]'),
            "radio/c.lua has a translation marker outside a double-quoted string": put("radio/c.lua", b'a = "\\@i18n(theme.signal)@"'),
            "radio/ is too large": put("radio/big.png", bytes(theme_index.MAX_BYTES)), "radio/ is too large ": lambda files: files.update({f"{TILES}radio/{i}.png": b"" for i in range(400)}), "radio/: Invalid": put("radio/con.lua", b""),
            "radio/ is too large with its texts": lambda files: files.update({TILES + "radio/many.lua": b'a = "@i18n(theme.signal)@"\n' * 6000,
                                                                              TILES + "i18n/en.json": json.dumps({"signal": "x" * 200, "battery_tile": "y"}).encode(), TILES + "i18n/de.json": b"{}"}),
            "radio/: Duplicate": put("radio/INIT.lua", b""), "radio/a.lua is not UTF-8 text": put("radio/a.lua", b"\xff"),
            "radio/a.lua has a translation marker of another form": put("radio/a.lua", b'"@i18n(a.b):lower()@"'),
            "screenshots/preflight.png": put("screenshots/preflight.png", png[:20]), "screenshots/inflight.png": drop("screenshots/inflight.png"),
            "screenshots/postflight.png": put("screenshots/postflight.png", png + bytes(301 * 1024)),
            "screenshots/preflight.png ": put("screenshots/preflight.png", wide), "screenshots/preflight.png  ": put("screenshots/preflight.png", png[:-12]),
            "radio/f.lua has a translation marker of another form": put("radio/f.lua", b'"@i18n(theme.signal)@i18n(theme.signal)@"'),
            "A text of the theme is missing": lambda files: files.update({TILES + "i18n/en.json": b'{"signal": "x@i", "battery_tile": "y"}', TILES + "i18n/de.json": b"{}",
                                                                       TILES + "radio/g.lua": b'"@i18n(theme.signal)@18n"'}),
            "radio/STATUS.LUA has a translation marker of another form": put("radio/STATUS.LUA", b'"@i18n(a.b):lower()@"'),
            "radio/d.lua has a translation marker outside a double-quoted string": put("radio/d.lua", b"-- a comment\rx = '@i18n(theme.signal)@'"),
            "radio/e.lua has a translation marker outside a double-quoted string": put("radio/e.lua", b'a = "\\1@i18n(theme.signal)@"'),
            "Invalid list ": put("radio/gr\u00f6\u00dfe.png", b""),
            "i18n/en.json is missing": drop("i18n/en.json"), "i18n/readme.txt is not a language file": put("i18n/readme.txt", b""),
            "i18n/de.json: the key 'Signal'": put("i18n/de.json", b'{"Signal": "x"}'),
            "i18n/de.json: the key 'signal' stands twice": put("i18n/de.json", b'{"signal": "x", "signal": "y"}'),
            "i18n/de.json: the text of signal": put("i18n/de.json", b'{"signal": "@i18n(app.loading)@"}'),
            "i18n/de.json has keys that en.json has not: extra": put("i18n/de.json", b'{"extra": "x"}'),
        }
        for reason, change in cases.items():
            with self.subTest(reason):
                index, output, left_out = built(change)
                self.assertEqual([theme["id"] for theme in index["themes"]], ["demo-gauge", "demo-later"])
                self.assertTrue(left_out[0].startswith("demo-tiles: " + reason.strip()), left_out)
                self.assertFalse([path for path in output if "/demo-tiles/" in path])

    def test_words_that_break_a_rule_are_left_out_alone(self):
        def words(**values):
            def change(files):
                files[TILES + "theme.json"] = json.dumps(dict(json.loads(files[TILES + "theme.json"]), **values)).encode()
            index, _, left_out = built(change)
            return (*(index["themes"][2].get(field) for field in ("about", "changes")), left_out)
        about, changes, _ = words()
        one = dict(version="1.1.0", text="x")
        # 0.100.0 before 0.95.0: compared as numbers, not as text.
        most = [dict(version=version, text="x" * 200) for version in ("1.1.0", *(f"0.{minor}.0" for minor in range(100, 5, -5)))]
        self.assertEqual(words(about="x" * 600, changes=[dict(change, more=1) for change in most]), ("x" * 600, most, []))
        for wrong in (None, 5, " ", "a\nb", "a\u2028b", "x" * 601):
            with self.subTest(about=wrong):
                self.assertEqual(words(about=wrong), (None, changes, ["demo-tiles: only about of its theme.json, which is not as it should be"]))
        for wrong in (None, {}, [], ["x"], [one] * 21, [dict(one, version="1.1")], [dict(one, version=1)], [dict(one, text="")], [dict(one, text="a\tb")], [dict(one, text="x" * 201)], [one, {}], [dict(one, version="1.1.1"), one],
                      [dict(one, version=version) for version in ("1.1.0", "1.0.0", "1.0.9", "1.0.10")], [one, one]):
            with self.subTest(changes=wrong):
                self.assertEqual(words(changes=wrong), (about, None, ["demo-tiles: only changes of its theme.json, which is not as it should be"]))

    def test_the_largest_theme_the_themes_repository_takes(self):
        def change(files):  # RADIO_LIMIT there
            files[TILES + "radio/big.png"] = bytes(1000 * 1024 - sum(len(data) for path, data in files.items() if path.startswith(TILES + "radio/")))
        index, _, left_out = built(change)
        self.assertEqual({theme["id"]: theme["size"] for theme in index["themes"]}["demo-tiles"], 1000 * 1024, left_out)
        themes.validate_index(index)

    def test_strings_as_lua_reads_them(self):
        for source in (b'"a \\z\n   @i18n(a.b)@"', b'"a\\\r\n@i18n(a.b)@"', b'"\\\\@i18n(a.b)@"', b'"\\123@i18n(a.b)@"', b"x = 'it\\'s' .. \"@i18n(a.b)@\"", b'-- "@i18n(a.b)@"', b'"\\\\1@i18n(a.b)@"',
                       b'"\\\\x4@i18n(a.b)@"', b'"\\\\u{4@i18n(a.b)@"', b'"\\x4F@i18n(a.b)@"', b'"\\u{41}@i18n(a.b)@"'):
            with self.subTest(source):
                self.assertEqual(list(theme_index.read_markers({"a.lua": source})), ["@i18n(a.b)@"])

    def test_a_text_is_no_part_of_an_escape(self):
        for escape in (b"\\", b"\\1", b"\\12", b"\\x", b"\\x4", b"\\\\\\xF", b"\\u{", b"\\u{1f"):
            with self.subTest(escape), self.assertRaisesRegex(theme_index.Rejected, "outside a double-quoted string"):
                theme_index.read_markers({"a.lua": b'"' + escape + b'@i18n(a.b)@"'})

    def test_any_text_is_read_in_one_pass(self):
        # In a process of its own, since nothing in this one could end it.
        script = r"""
import theme_index
for start, part in (('"', r"\z"), ("'", r"\z "), ('"', r'\"'), ('"', "\\"), ("", "--[[\n"), ("", "[["), ("[==[", "]="), ("", '"@i18n(a.b)@"\n'), ("--", "@i18n(a.b)@"), ("--\U0001f681", "@i18n(a.b)@1")):
    text = start + part * (theme_index.MAX_BYTES // len(part))
    theme_index.read_markers({"a.lua": text.encode()})
print("read")"""
        done = subprocess.run([sys.executable, "-c", script], cwd=ROOT / "tools", capture_output=True, text=True, timeout=60)
        self.assertEqual((done.stdout.strip(), done.stderr), ("read", ""))

    def test_what_has_no_end_is_no_place_for_a_text(self):
        for source in (b'"@i18n(a.b)@\n', b'x = "a\\z\n@i18n(a.b)@', b"--[[ @i18n(a.b)@\n", b"[[ '\n\"@i18n(a.b)@\""):
            with self.subTest(source), self.assertRaisesRegex(theme_index.Rejected, "outside a double-quoted string"):
                theme_index.read_markers({"a.lua": source})

    def test_a_list_that_would_be_too_large(self):
        with patch.object(theme_index, "MAX_INDEX", 64 * 1024 + 4000):
            index, output, left_out = built()
        self.assertEqual([theme["id"] for theme in index["themes"]], ["demo-gauge", "demo-later"])
        self.assertEqual(left_out, ["demo-tiles: the list would become too large"])
        self.assertFalse([path for path in output if "/demo-tiles/" in path])

    def test_words_take_the_room_of_no_theme(self):
        bare = [{key: value for key, value in theme.items() if key not in ("about", "changes")} for theme in built()[0]["themes"]]
        with patch.object(theme_index, "MAX_INDEX", 64 * 1024 + 100 + sum(len(json.dumps(theme, ensure_ascii=False).encode()) for theme in bare)):
            index, _, left_out = built()
        self.assertEqual([theme["id"] for theme in index["themes"]], ["demo-gauge", "demo-later", "demo-tiles"])
        self.assertEqual([theme["id"] for theme in index["themes"] if "about" in theme or "changes" in theme], ["demo-gauge"], "the ones there is room for")
        self.assertEqual(left_out, ["demo-tiles: only what its theme.json says of it, the list would become too large"])

    def published(self, answers, before):
        """What a deployment of both lists holds: `answers`, by system, what its repositories give, an error or
        (files, suites); `before`, by system, what the page has now, an error or an index with its files."""
        def read(source, what):
            answer = answers[source.source.system]
            if isinstance(answer, Exception):
                raise answer
            return answer[what]

        def page(url, limit, timeout=20):
            path = url.removeprefix(theme_index.ADDRESS)
            for system, found in before.items():
                name = themes.SYSTEMS[system].published
                if path.split("/")[0] in (name, name + ".json"):
                    if isinstance(found, Exception):
                        raise found
                    return json.dumps(found[0]).encode() if path == name + ".json" else found[1][path]
            raise AssertionError(url)
        with tempfile.TemporaryDirectory() as directory, patch.object(themes, "fetch", page), patch("sys.argv", ["theme_index.py", "--out", directory]), \
                patch.object(theme_index.GitHub, "themes", lambda source: (read(source, 0), COMMIT)), patch.object(theme_index.GitHub, "suites", lambda source: read(source, 1)), \
                patch("builtins.print") as said:
            status = theme_index.main()
            files = {path.relative_to(directory).as_posix(): path.read_bytes() for path in Path(directory).rglob("*") if path.is_file()}
        return status, files, [" ".join(map(str, call.args)) for call in said.call_args_list]

    def test_each_list_is_made_by_itself(self):
        good, lost = (repository(), suites()), OSError("no answer")
        def absent(code=404):
            return HTTPError("x", code, "x", None, None)
        def last(source):
            index, output, _ = theme_index.build(source, repository(), COMMIT, suites(), NOW)
            return index, output
        fresh, kept = last(EDGETX), last(ETHOS)
        self.assertEqual({path.split("/")[0] for path in fresh[1]}, {"themes"})
        self.assertEqual({path.split("/")[0] for path in kept[1]}, {"themes-ethos"})
        self.assertEqual([path.replace("themes-ethos/", "themes/", 1) for path in kept[1]], list(fresh[1]))
        # Both are there.
        status, files, _ = self.published({"EdgeTX": good, "Ethos": good}, {})
        self.assertEqual((status, set(files)), (0, {"themes.json", "themes-ethos.json", *fresh[1], *kept[1]}))
        # The repository of the Ethos themes has nothing in it yet, and the page no list of them: that is no failure.
        for code in (404, 409):
            def refuse(url, limit, timeout, code=code):
                raise HTTPError(url, code, "x", None, None)
            with self.assertRaises(theme_index.NothingYet) as none:
                theme_index.GitHub(ETHOS, refuse).themes()
            status, files, said = self.published({"EdgeTX": good, "Ethos": none.exception}, {"Ethos": absent()})
            self.assertEqual((status, set(files)), (0, {"themes.json", *fresh[1]}))
            self.assertEqual((said[-1], [line for line in said if "::warning" in line]), ("Themes for Ethos: none yet", []))
        # Not so for the themes pilots know of: their list has to be there.
        status, files, said = self.published({"EdgeTX": none.exception, "Ethos": good}, {"EdgeTX": absent()})
        self.assertEqual((status, set(files), len([line for line in said if "::warning" in line])), (1, {"themes-ethos.json", *kept[1]}, 1))
        # Something else that is not there is a failure, and so is a page that does not answer.
        for error, last in ((absent(), absent()), (none.exception, lost)):
            status, files, said = self.published({"EdgeTX": good, "Ethos": error}, {"Ethos": last})
            self.assertEqual((status, set(files), len([line for line in said if "::warning" in line])), (1, {"themes.json", *fresh[1]}, 1))
        # The files of one cannot be written: the other is.
        write = theme_index.write
        for source in theme_index.SOURCES:
            def full(edition, *args, source=source):
                if edition is source:
                    raise OSError("no room")
                write(edition, *args)
            with patch.object(theme_index, "write", full):
                status, files, said = self.published({"EdgeTX": good, "Ethos": good}, {})
            self.assertEqual((status, [name for name in files if name.endswith(".json")]), (1, ["themes-ethos.json" if source is EDGETX else "themes.json"]))
            self.assertIn(f"::warning title=Dashboard themes for {source.system}::no room", said)
        # One cannot be read: the page keeps its last list of it, and the other one is new.
        for source, system, old in ((EDGETX, "EdgeTX", fresh), (ETHOS, "Ethos", kept)):
            for error in (lost, absent(), none.exception):
                name = themes.SYSTEMS[system].published + ".json"
                status, files, said = self.published({"EdgeTX": good, "Ethos": good, system: error}, {system: old})
                self.assertEqual((status, set(files)), (0, {"themes.json", "themes-ethos.json", *fresh[1], *kept[1]}))
                self.assertEqual(json.loads(files[name]), old[0], "with its own date")
                self.assertEqual({path: files[path] for path in old[1]}, old[1])
                self.assertTrue(any(line.startswith(f"::warning title=Dashboard themes for {system}::No new list ({error})") for line in said), said)
            # Neither the new nor the last one: the other is published all the same, and the build says so.
            status, files, said = self.published({"EdgeTX": good, "Ethos": good, system: lost}, {system: lost})
            self.assertEqual((status, name in files, len(files) > 10), (1, False, True))
            self.assertEqual(len([line for line in said if "::warning" in line]), 1)

    def test_a_hebrew_text_as_each_suite_turns_it_round(self):
        tables = {"en": {"x": {"english": "%s: 100% of %d", "translation": "%s: 100% of %d"}},
                  "he": {"x": {"english": "%s: 100% of %d", "translation": "%s: \u05d0\u05d1\r\n\u05d2 %d", "reverse_text": True}}}
        markers = {"@i18n(x)@": ("x", False)}
        turned = {source.system: theme_index.work_out(markers, {}, tables, source.turned)["texts"]["he"]["@i18n(x)@"] for source in theme_index.SOURCES}
        self.assertEqual(turned["Ethos"], "%s\u05d1\u05d0 :\\n \u05d2%d", "a value keeps its place, as in the Ethos suite's own build")
        self.assertEqual(turned["EdgeTX"], "\u05d1\u05d0 :s%\\nd% \u05d2", "as the EdgeTX suite's own build does it")

    def test_an_archive_that_is_too_large_is_not_unpacked(self):
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as bundle:
            bundle.writestr("x/a", bytes(1000))
            bundle.writestr("x/b", bytes(1000))
        self.assertEqual(theme_index.read_archive(archive.getvalue(), "x/"), {"a": bytes(1000), "b": bytes(1000)})
        for limit, value in (("MAX_UNPACKED", 1999), ("MAX_ENTRIES", 1)):
            with self.subTest(limit), patch.object(theme_index, limit, value), patch.object(zipfile.ZipFile, "read", side_effect=AssertionError("unpacked")), \
                    self.assertRaisesRegex(ValueError, "too large"):
                theme_index.read_archive(archive.getvalue(), "x/")
        # An entry that names a smaller size than it has gives no more than that.
        data = archive.getvalue().replace(struct.pack("<I", 1000), struct.pack("<I", 10)).replace(struct.pack("<I", zlib.crc32(bytes(1000))), struct.pack("<I", zlib.crc32(bytes(10))))
        self.assertEqual(theme_index.read_archive(data, "x/"), {"a": bytes(10), "b": bytes(10)})

    def test_what_the_apps_refuse_costs_only_that_theme(self):
        def change(files):
            files[TILES + "radio/" + "a" * 201 + ".lua"] = b""
        def contract(files):
            files[TILES + "theme.json"] = files[TILES + "theme.json"].replace(b'"contract": 1', b'"contract": 9007199254740993')
        for work in (change, contract):
            index, _, left_out = built(work)
            self.assertEqual([theme["id"] for theme in index["themes"]], ["demo-gauge", "demo-later"])
            self.assertEqual(left_out, ["demo-tiles: Invalid list of themes."])

    def test_who_maintains_a_theme(self):
        def marked(data):
            index, _, left_out = built(lambda files: files.pop("maintained.json") if data is None else files.update({"maintained.json": data}))
            return [theme["id"] for theme in index["themes"] if theme["maintained"]], left_out
        self.assertEqual(marked(b'["demo-later", "demo-tiles"]'), (["demo-later", "demo-tiles"], []))
        self.assertEqual(marked(b"[]"), ([], []))
        self.assertEqual(marked(None), ([], []), "without the file no theme is marked")
        self.assertEqual(marked(b'["demo-tiles", "no-such-theme"]'), (["demo-tiles"], ["maintained.json names no-such-theme, which is no theme"]))
        for data in (b"", b"[", b"\xff", b'"demo-tiles"', b'{"demo-tiles": true}', b'["demo-tiles", 1]', b'["demo-tiles", "../x"]', b"null", b"[" * 200000):
            with self.subTest(data[:30]):
                found, left_out = marked(data)
                self.assertEqual(found, [], "never the other way round")
                self.assertTrue(left_out[0].startswith("maintained.json ") and left_out[0].endswith("no theme is marked as maintained by Rotorflight"), left_out)

        def itself(files):
            files.pop("maintained.json")
            files[TILES + "theme.json"] = json.dumps(dict(json.loads(files[TILES + "theme.json"]), maintained=True)).encode()
        self.assertFalse(any(theme["maintained"] for theme in built(itself)[0]["themes"]), "a theme cannot mark itself")

    def test_an_empty_text_of_the_suite_is_the_english_one(self):
        releases = suites()
        releases[2]["tables"] = dict(releases[2]["tables"], de={"widgets": {"dashboard": dict(releases[2]["tables"]["de"]["widgets"]["dashboard"], voltage="")}})
        tiles = next(theme for theme in built(releases=releases)[0]["themes"] if theme["id"] == "demo-tiles")["suites"]["snapshot/0.3.0"]
        self.assertEqual((tiles["partly"], tiles["texts"]["de"]["@i18n(widgets.dashboard.voltage):upper()@"]), (["de"], "VOLTAGE"))

    def test_an_empty_repository_is_an_empty_list(self):
        index, output, left_out = theme_index.build(EDGETX, {"README.md": b"", "themes/.gitkeep": b""}, COMMIT, suites(), NOW)
        self.assertEqual((index["themes"], output, left_out), ([], {}, []))

    def reading(self, edition, name, contract_file, folder, tables):
        """Also the main branch, which nobody asks for in these themes, at the one commit its name stood for."""
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as bundle:
            for path, data in repository().items():
                bundle.writestr(f"{name}-themes-{COMMIT}/{path}", data)
            link = zipfile.ZipInfo(f"{name}-themes-{COMMIT}/{TILES}radio/link.lua")
            link.external_attr = 0o120777 << 16
            bundle.writestr(link, "/etc/passwd")
        suite = f"https://raw.githubusercontent.com/rotorflight/{name}/refs/tags/"
        rows = [dict(tag_name=tag, draft=draft, published_at=date) for tag, draft, date in
                (("snapshot/0.3.0", False, "2026-10-01"), ("release/1.0.0", False, "2026-12-01"), ("release/9.9.9", True, "2026-12-02"), ("other", False, "2026-12-03"))]
        answers = {
            f"https://api.github.com/repos/rotorflight/{name}-themes/commits/HEAD": json.dumps({"sha": COMMIT}).encode(),
            f"https://codeload.github.com/rotorflight/{name}-themes/zip/{COMMIT}": archive.getvalue(),
            f"https://api.github.com/repos/rotorflight/{name}/releases?per_page=100&page=1": json.dumps(rows[:1] + 99 * [dict(rows[0], draft=True)]).encode(),
            f"https://api.github.com/repos/rotorflight/{name}/releases?per_page=100&page=2": json.dumps(rows[1:]).encode(),
            suite + "release/1.0.0/" + contract_file: b"-- the version\nlocal CONTRACT = 1\n\nlocal M = {}\n",
            f"https://api.github.com/repos/rotorflight/{name}/git/trees/release/1.0.0:{folder}":
                json.dumps({"tree": [{"path": entry} for entry in (*tables, "init.lua", "README.md")]}).encode(),
            **{f"{suite}release/1.0.0/{folder}/{entry}": data for entry, data in tables.items()},
        }
        head, raw = "a" * 40, f"https://raw.githubusercontent.com/rotorflight/{name}/"
        answers.update({f"https://api.github.com/repos/rotorflight/{name}/commits/master": json.dumps({"sha": head}).encode(),
                        f"{raw}{head}/{contract_file}": b"local CONTRACT = 7\n",
                        f"https://api.github.com/repos/rotorflight/{name}/git/trees/{head}:{folder}": json.dumps({"tree": [{"path": entry} for entry in tables]}).encode(),
                        **{f"{raw}{head}/{folder}/{entry}": data for entry, data in tables.items()}})
        lost = [ConnectionError("lost")]

        def get(url, limit, timeout):
            if lost:
                raise lost.pop()
            if url not in answers:
                raise HTTPError(url, 404, "Not Found", None, None)
            return answers[url]
        source = theme_index.GitHub(edition, get, pauses=(0,))
        files, commit = source.themes()
        self.assertEqual((files, commit), (repository(), COMMIT), "a link is not taken for a file")
        found = source.suites()
        self.assertEqual([(entry["tag"], entry["contract"], sorted(entry["tables"])) for entry in found],
                         [("release/1.0.0", 1, ["de", "en"]), ("snapshot/0.3.0", 0, [])])
        main = source.main()
        self.assertEqual((main["tag"], main["contract"], main["tables"]), ("master", 7, found[0]["tables"]))
        published = themes.SYSTEMS[edition.system].published
        with tempfile.TemporaryDirectory() as directory:
            index, output, _ = theme_index.build(edition, files, commit, found, NOW)
            theme_index.write(edition, Path(directory), index, output)
            self.assertEqual(json.loads((Path(directory) / (published + ".json")).read_text(encoding="utf-8")), index)
            for theme in index["themes"]:
                for entry in theme["files"]:
                    self.assertEqual((Path(directory) / published / commit / theme["id"] / "radio" / entry["path"]).stat().st_size, entry["size"])
        return index

    def test_reading_the_public_repositories(self):
        lua = {f"{name}.lua": (FIXTURE / "suite" / f"{name}.lua").read_bytes() for name in ("de", "en")}

        def as_json(name):
            """The same texts as the Ethos suite keeps them."""
            def leaves(node):
                return {key: leaves(value) if isinstance(value, dict) else dict(english="English", translation=value, needs_translation=False) for key, value in node.items()}
            return json.dumps(leaves(theme_index.load_table(lua[name + ".lua"])), ensure_ascii=False).encode()
        edgetx = self.reading(EDGETX, "rotorflight-lua-edgetx-suite", "src/rfsuite/widgets/dashboard/theme_api.lua", "src/rfsuite/i18n", lua)
        ethos = self.reading(ETHOS, "rotorflight-lua-ethos-suite", "src/rfsuite/widgets/dashboard/theme_contract.lua", "bin/i18n/json", {f"{name}.json": as_json(name) for name in ("de", "en")})
        self.assertEqual(ethos, edgetx, "the same themes and the same texts make the same list")


if __name__ == "__main__":
    if sys.argv[1:] == ["--write"]:
        text = json.dumps(built()[0], ensure_ascii=False, indent=1) + "\n"
        (FIXTURE / "themes.json").write_text(text, encoding="utf-8", newline="\n")
    else:
        unittest.main()
