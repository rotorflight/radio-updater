"""Publishes the dashboard themes beside the page: dist/themes.json and dist/themes/<commit>/<id>/ those of RFSuite
for EdgeTX, dist/themes-ethos.json and dist/themes-ethos/ those of RFSuite for Ethos.

    python3 tools/theme_index.py            # reads the public themes repositories and the suites' releases

The page and the desktop app read these lists when they read the catalogue. A list names, for
every theme of its themes repository at one commit, its files and pictures with size and SHA-256, and for
every published release of its suite the texts that stand for the theme's translation markers, in
each of the suite's languages. So the texts are worked out here, once: the apps only put them in.

A theme that breaks a rule is left out and named in the output, with the reason; the others are published. Only its
`about` and `changes` are left out alone: they are words, and whether it can be installed does not depend on them.
Nothing of a theme is run. Each list is made by itself, and one that fails does not stop the other: if its repositories
cannot be read, the list the page has now is published again, with its own date; if that cannot be read either, there is
none in this deployment and the exit status is 1. A themes repository that has nothing in it yet has no list; that
is no failure as long as its themes are not announced (SYSTEMS in standalone/themes.py).
"""
import argparse
from bisect import bisect_left
from datetime import datetime, timezone
import hashlib
import io
import json
from pathlib import Path
import os
import re
import stat
import struct
import sys
import tempfile
import time
from typing import Callable, NamedTuple
from urllib.error import HTTPError
import zipfile
import zlib

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "standalone"))
import development_i18n as i18n  # noqa: E402
from core import TAG, connection_lost, fetch, unique_paths, valid_path  # noqa: E402
from themes import ADDRESS, MAIN, MAX_BYTES, MAX_FILES, MAX_INDEX, SYSTEMS, download, load_index, needed_release, put_texts_in, reserved, validate_index  # noqa: E402


def _reverse_around_tokens(text):
    """A Hebrew text as the build of RFSuite for Ethos turns it round (_reverse_keeping_format_tokens in its
    resolve_i18n_tags.py): a "%s" stays whole and in its place."""
    return "\n".join("".join(part if at % 2 else part[::-1] for at, part in enumerate(re.split("(%[sdf])", line))) for line in re.split("\r\n|[\r\n]", text))


class Source(NamedTuple):
    """Where the themes of a suite and what they need of its releases come from."""
    system: str
    themes: str
    suite: str
    contract: str  # the file that names the version of the theme contract
    languages: str  # the folder of the language tables
    table: str  # what their names end in
    turned: Callable[[str], str]  # a Hebrew text as the suite's own build turns it round


SOURCES = [
    Source("EdgeTX", "rotorflight/rotorflight-lua-edgetx-suite-themes", "rotorflight/rotorflight-lua-edgetx-suite",
           "src/rfsuite/widgets/dashboard/theme_api.lua", "src/rfsuite/i18n", ".lua", i18n._reverse_text_for_hebrew_display),
    Source("Ethos", "rotorflight/rotorflight-lua-ethos-suite-themes", "rotorflight/rotorflight-lua-ethos-suite",
           "src/rfsuite/widgets/dashboard/theme_contract.lua", "bin/i18n/json", ".json", _reverse_around_tokens),
]
MAINTAINED_FILE = "maintained.json"
CONTRACT = re.compile(r"^local CONTRACT = ([0-9]{1,6})\s*$", re.M)

ID = re.compile(r"[a-z0-9][a-z0-9-]{1,23}")
RESERVED = {"con", "prn", "aux", "nul"} | {f"{name}{i}" for name in ("com", "lpt") for i in range(1, 10)}
VERSION = re.compile(r"[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}")  # the apps compare these digits only
HANDLE = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}")
SCREEN = re.compile(r"[0-9]{3,4}x[0-9]{3,4}")
LANGUAGE = re.compile(r"[a-z]{2}(?:-[a-z]{2})?")
PICTURES = ("preflight.png", "inflight.png", "postflight.png")
MAX_PICTURE = 300 * 1024
MAX_SIDE = 1024  # pixels; the largest screen of a radio is 800x480
# What a radio needs of a theme. The files are served beside the page, so nothing a browser would run may be among them.
KINDS = (".lua", ".png")
MAX_TEXT = 200
MAX_ARCHIVE = 256 * 1024 * 1024
MAX_UNPACKED = 512 * 1024 * 1024
MAX_ENTRIES = 100000

# The two forms a theme may use. A key of the theme's own begins with "theme."; every other one is the suite's.
MARKER = re.compile(r"@i18n\(\s*([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*\)(:upper\(\))?@")
MARKER_START = "@i18n"
OWN = "theme."
OWN_KEY = re.compile(r"[a-z0-9_]{1,48}")


class Rejected(ValueError):
    """A theme that is not published, with the reason."""


def _object(pairs):
    found = {}
    for key, value in pairs:
        if key in found:
            raise Rejected(f"the key {key!r} stands twice")
        found[key] = value
    return found


def read_json(name, data):
    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=_object)
        json.dumps(value, ensure_ascii=False).encode("utf-8")  # half a surrogate pair has no place in any file
    except Rejected as error:
        raise Rejected(f"{name}: {error}") from None
    except (ValueError, RecursionError) as error:
        raise Rejected(f"{name} cannot be read: {error}") from None
    if not isinstance(value, dict):
        raise Rejected(f"{name} is not a JSON object")
    return value


def _is_line(value, longest):
    return isinstance(value, str) and bool(value.strip()) and len(value) <= longest and not re.search(r"[\x00-\x1f\x7f-\x9f\u2028\u2029]", value)


def _text(manifest, field, longest):
    if not _is_line(manifest.get(field), longest):
        raise Rejected(f"theme.json: {field}")
    return manifest[field]


def _list(value, field, pattern):
    if (not isinstance(value, list) or not 0 < len(value) <= 50 or len(set(map(str, value))) != len(value)
            or any(not isinstance(item, str) or not pattern.fullmatch(item) for item in value)):
        raise Rejected(f"theme.json: {field}")
    return value


def read_manifest(folder, data):
    """The fields of theme.json the apps show or decide by, each checked (THEME_JSON.md there)."""
    manifest = read_json("theme.json", data)
    if manifest.get("schema") != 1 or isinstance(manifest.get("schema"), bool):
        raise Rejected("theme.json: schema")
    if manifest.get("id") != folder or not ID.fullmatch(folder) or folder in RESERVED:
        raise Rejected("theme.json: id")
    contract = manifest.get("contract")
    if not isinstance(contract, int) or isinstance(contract, bool) or contract < 1:
        raise Rejected("theme.json: contract")
    if not VERSION.fullmatch(_text(manifest, "version", 20)):
        raise Rejected("theme.json: version")
    suite = manifest.get("suite")
    status = manifest.get("status", "active")
    if status not in ("active", "unmaintained"):
        raise Rejected("theme.json: status")
    return dict(id=folder, name=_text(manifest, "name", 24), description=_text(manifest, "description", 120),
                version=manifest["version"], maintainers=_list(manifest.get("maintainers"), "maintainers", HANDLE),
                contract=contract, tested=[] if on_main(manifest) else _list(suite.get("tested") if isinstance(suite, dict) else None, "suite.tested", TAG),
                resolutions=_list(manifest.get("resolutions"), "resolutions", SCREEN), status=status)


def on_main(manifest):
    """Whether a theme was tested on the suite's main branch, since no release has its version of the contract yet (MAIN in
    standalone/themes.py). Its `tested` is empty in the list: the released desktop app 0.4.1 takes each word there for a tag."""
    return isinstance(manifest.get("suite"), dict) and manifest["suite"].get("tested") == [MAIN]


def _newest_first(versions):
    numbers = [tuple(map(int, version.split("."))) for version in versions]
    return numbers == sorted(set(numbers), reverse=True)


def read_words(data):
    """What a theme says of itself beside its description, each only where theme.json has it (the limits are those of
    tools/lint_themes.py there), and the names of those that are not as they should be."""
    manifest, words, wrong = read_json("theme.json", data), {}, []
    about, changes = manifest.get("about"), manifest.get("changes")
    if _is_line(about, 600):
        words["about"] = about
    elif "about" in manifest:
        wrong.append("about")
    if (isinstance(changes, list) and 0 < len(changes) <= 20 and all(isinstance(change, dict) and _is_line(change.get("version"), 20)
            and VERSION.fullmatch(change["version"]) and _is_line(change.get("text"), 200) for change in changes)
            and changes[0]["version"] == manifest.get("version") and _newest_first([change["version"] for change in changes])):
        words["changes"] = [dict(version=change["version"], text=change["text"]) for change in changes]
    elif "changes" in manifest:
        wrong.append("changes")
    return words, wrong


def read_own_texts(files):
    """{language: {key: text}} from the theme's i18n folder; {} for a theme that takes every text from the suite."""
    texts = {}
    for path in sorted(files):
        if not path.startswith("i18n/"):
            continue
        name = path[len("i18n/"):]
        if not name.endswith(".json") or not LANGUAGE.fullmatch(name[:-5]):
            raise Rejected(f"{path} is not a language file")
        found = read_json(path, files[path])
        for key, text in found.items():
            if not OWN_KEY.fullmatch(key):
                raise Rejected(f"{path}: the key {key!r}")
            if (not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT or MARKER_START in text
                    or re.search(r"[\x00-\x09\x0b-\x1f\x7f]", text)):
                raise Rejected(f"{path}: the text of {key}")
        texts[name[:-5]] = found
    if texts and "en" not in texts:
        raise Rejected("i18n/en.json is missing")
    for language, found in texts.items():
        extra = sorted(set(found) - set(texts["en"]))
        if extra:
            raise Rejected(f"i18n/{language}.json has keys that en.json has not: {', '.join(extra)}")
    return texts


# Each goes on to where it ends or, without an end, to where Lua gives up, and there is one way only to read it: so any
# text is read in one pass, also one that is no Lua.
LEXER = re.compile(r"""
      --\[(?P<comment>=*)\[ (?: .*?\](?P=comment)\] | .* )        # a long comment
    | (?P<line>--[^\r\n]*)
    | \[(?P<long>=*)\[ (?: .*?\](?P=long)\] | .* )                # a long string
    | " (?: \\z\s*+ | \\\r\n | \\\n\r | \\[^z] | [^"\\\r\n] )*+ (?P<double>")?
    | ' (?: \\z\s*+ | \\\r\n | \\\n\r | \\[^z] | [^'\\\r\n] )*+ '?""", re.S | re.X | re.A)


OPEN_ESCAPE = re.compile(r"(?<!\\)(?:\\\\)*\\(?:x[0-9A-Fa-f]?|u\{[0-9A-Fa-f]*)\Z")  # at the end of a text


def safe_places(text):
    """Where a marker may stand in a Lua file: in a double-quoted string, for which its text is escaped, or in a
    comment that ends with its line."""
    return [match.span() for match in LEXER.finditer(text) if match["double"] or match["line"]]


def png_size(data):
    """(width, height) of a PNG by its first chunk, None when that is none."""
    if len(data) < 33 or data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" or struct.unpack(">I", data[29:33])[0] != zlib.crc32(data[12:29]):
        return None
    return struct.unpack(">II", data[16:24])


def read_markers(files):
    """Every marker of the theme's Lua files as it is written, with its key: {marker: (key, upper)}."""
    markers = {}
    for path, data in files.items():
        if not path.lower().endswith(".lua"):
            continue
        try:
            text = data.decode("utf-8")
        except UnicodeDecodeError:
            raise Rejected(f"radio/{path} is not UTF-8 text") from None
        found = list(MARKER.finditer(text))
        if len(found) != text.count(MARKER_START):
            raise Rejected(f"radio/{path} has a translation marker of another form")
        places, read = safe_places(text), 0
        for match in found:
            start, end = places[bisect_left(places, (match.start(),)) - 1] if places else (0, 0)  # the last that begins before it
            before = text[max(start, read):match.start()]
            read = match.end()
            stem = before.rstrip("0123456789")
            if (not start < match.start() < match.end() <= end
                    or (len(stem) - len(stem.rstrip("\\"))) % 2 and len(before) - len(stem) < 3 or OPEN_ESCAPE.search(before)):  # an escape the text would become part of
                raise Rejected(f"radio/{path} has a translation marker outside a double-quoted string")
            markers[match[0]] = (match[1], bool(match[2]))
    return markers


def lua_text(text, upper, reverse, own, turned):
    """A text as it stands inside a double-quoted Lua string. The suite's texts are put in exactly as its own
    build does it (development_i18n); one of a theme's own is plain text, so its backslashes are escaped too."""
    if upper:
        text = text.upper()
    if i18n._should_reverse_text(text, reverse):
        text = turned(text)
    return i18n._sanitize_for_insertion(text.replace("\\", "\\\\") if own else text)


def work_out(markers, own, tables, turned):
    """What each marker stands for in each language of one suite release. A text missing in a language is
    the English one; a key English has not either is missing altogether. The suite's own fallbacks for old
    keys do not count: a theme names a key the release has."""
    texts, partly, missing = {}, [], set()
    for language in sorted(tables, key=lambda name: (name != "en", name)):
        texts[language], english = {}, False
        for marker, (key, upper) in sorted(markers.items()):
            mine = key.startswith(OWN)
            found = None
            for source in dict.fromkeys((language, "en")):
                if mine:
                    text = own.get(source, {}).get(key[len(OWN):])
                    found = None if text is None else (text, None)
                else:
                    found = i18n.resolve_key(tables[source], key)
                if found is not None and found[0] and MARKER_START not in found[0]:
                    english = english or source != language
                    break
                found = None
            if found is None:
                missing.add(key)
            else:
                texts[language][marker] = lua_text(found[0], upper, found[1], mine, turned)
        if english:
            partly.append(language)
    return {"missing": sorted(missing)} if missing else {"texts": texts, "partly": partly}


def record(name, data):
    return dict(path=name, size=len(data), sha256=hashlib.sha256(data).hexdigest())


def read_theme(folder, files, suites, source, main=None):
    """One theme's entry of the index, and the files to publish for it, by their path in the theme's folder. `main`: the
    suite's main branch as a release has it, for a theme that was tested there."""
    if "theme.json" not in files:
        raise Rejected("theme.json is missing")
    theme = read_manifest(folder, files["theme.json"])
    radio = {path[len("radio/"):]: data for path, data in files.items() if path.startswith("radio/")}
    if "init.lua" not in radio:
        raise Rejected("radio/init.lua is missing")
    try:
        for path in radio:
            valid_path(path)
        unique_paths(list(radio))
    except ValueError as error:
        raise Rejected(f"radio/: {error}") from None
    other = sorted(path for path in radio if not path.lower().endswith(KINDS))
    if other:
        raise Rejected(f"radio/{other[0]} is neither a Lua file nor a PNG picture")
    for path in sorted(radio):
        if reserved(path):
            raise Rejected(f"radio/{path} has a name that is written to beside a theme's files")
    # What the apps take. The themes repository asks for less, RADIO_LIMIT in its tools/lint_themes.py, to leave room for the texts.
    if len(radio) > MAX_FILES or sum(map(len, radio.values())) > MAX_BYTES:
        raise Rejected("radio/ is too large")
    pictures = {}
    for name in PICTURES:
        data = files.get("screenshots/" + name)
        size = png_size(data) if data is not None and len(data) <= MAX_PICTURE else None
        if size is None or not data.endswith(b"\0\0\0\0IEND\xaeB`\x82") or not all(0 < side <= MAX_SIDE for side in size):
            raise Rejected(f"screenshots/{name}")
        pictures[name] = data
    markers, own = read_markers(radio), read_own_texts(files)
    theme.update(size=sum(map(len, radio.values())), files=[record(path, radio[path]) for path in sorted(radio)],
                 pictures=[record(name, pictures[name]) for name in PICTURES], suites={})
    # The oldest release the theme is made for: on an older one it can be installed all the same, with the texts it will
    # need, since these are put in for good.
    needed = needed_release(dict(suites=suites), theme["contract"])
    first = next((suite for suite in suites if suite["tag"] == needed), None)
    here = not theme["tested"]  # on_main()
    if here and main["contract"] < theme["contract"]:
        raise Rejected(f"the suite's main branch has version {main['contract']} of the theme contract, the theme needs {theme['contract']}")
    for suite in [main] if here else suites:  # no release can be told that the theme was tried on it
        if suite["contract"]:
            of = suite if suite["contract"] >= theme["contract"] else first or suite
            found = theme["suites"][suite["tag"]] = work_out(markers, own, of["tables"], source.turned)
            for language, table in found.get("texts", {}).items():
                # As the apps do it, which refuse what this refuses, and a theme larger than this with its texts.
                if sum(len(put_texts_in(data, table) if path.lower().endswith(".lua") else data) for path, data in radio.items()) > MAX_BYTES:
                    raise Rejected(f"radio/ is too large with its texts ({suite['tag']}, {language})")
    output = {"radio/" + path: data for path, data in radio.items()}
    output.update({"screenshots/" + name: data for name, data in pictures.items()})
    return theme, output


def read_maintained(data):
    """The ids of the themes the Rotorflight team maintains: a list of its own in the themes repository, so that no
    theme marks itself. A list that is missing or not what it should be marks none."""
    if data is None:
        return set()
    try:
        value = json.loads(data.decode("utf-8"))
    except (ValueError, RecursionError) as error:
        raise Rejected(f"cannot be read: {error}") from None
    if not isinstance(value, list) or any(not isinstance(item, str) or not ID.fullmatch(item) for item in value):
        raise Rejected("is not a list of theme ids")
    return set(value)


def build(source, files, commit, suites, now=None, main=None):
    """`files`: the themes repository at `commit`, path to bytes. `suites`: the published releases, each with its
    tag, contract (0: it has none) and language tables; `main`: gives the suite's main branch in the same form, called
    only where a theme was tested there. Returns (index, files to publish, themes left out)."""
    folders = {}
    for path, data in files.items():
        parts = path.split("/")
        if parts[0] == "themes" and len(parts) > 2:
            folders.setdefault(parts[1], {})["/".join(parts[2:])] = data
    generated = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    listed = dict(format=1, generatedAt=generated, commit=commit, themes=[],
                  suites=[{name: suite[name] for name in ("tag", "contract", "contractFrom") if name in suite} for suite in suites])
    themes, output, left_out, room = [], {}, [], MAX_INDEX - 64 * 1024
    try:
        maintained = read_maintained(files.get(MAINTAINED_FILE))
    except Rejected as error:
        maintained = set()
        left_out.append(f"{MAINTAINED_FILE} {error}: no theme is marked as maintained by Rotorflight")
    for folder in sorted(maintained - set(folders)):
        left_out.append(f"{MAINTAINED_FILE} names {folder}, which is no theme")
    branch = main() if any(_names_main(folder, found.get("theme.json")) for folder, found in folders.items()) else None  # what fails here ends the whole list
    for folder in sorted(folders):
        try:
            theme, published = read_theme(folder, folders[folder], suites, source, branch)
            theme["maintained"] = folder in maintained
            # The apps refuse a list with anything they do not know, so each theme has to pass their own check here.
            validate_index(dict(listed, themes=[theme]))
            size = len(json.dumps(theme, ensure_ascii=False).encode("utf-8"))
            if size > room:
                raise Rejected("the list would become too large")
            room -= size
        except ValueError as error:
            left_out.append(f"{folder}: {error}")
            continue
        themes.append(theme)
        output.update({f"{SYSTEMS[source.system].published}/{commit}/{folder}/{path}": data for path, data in published.items()})
        for tag, found in theme["suites"].items():
            if "missing" in found:
                left_out.append(f"{folder} for {tag}: texts the release has not: {', '.join(found['missing'])}")
    for theme in themes:  # last, so that no words take the room of a theme
        words, wrong = read_words(folders[theme["id"]]["theme.json"])
        left_out += [f"{theme['id']}: only {field} of its theme.json, which is not as it should be" for field in wrong]
        size = len(json.dumps(words, ensure_ascii=False).encode("utf-8"))
        if words and size > room:
            left_out.append(f"{theme['id']}: only what its theme.json says of it, the list would become too large")
            continue
        room -= size
        theme.update(words)
    themes.sort(key=lambda theme: (theme["name"].casefold(), theme["id"]))
    return validate_index(dict(listed, themes=themes)), output, left_out


def _names_main(folder, data):
    try:
        return data is not None and not read_manifest(folder, data)["tested"]
    except Rejected:
        return False  # which is said of that theme when it is read


def load_table(data, table=".lua"):
    """One of the suite's language tables, read by the suite's own reader (it takes a file)."""
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / ("table" + table)
        path.write_bytes(data)
        return i18n.load_translations(path)


def read_archive(data, prefix):
    files = {}
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        # Before anything is unpacked. No entry gives more than the size it names: zipfile stops there.
        if len(archive.infolist()) > MAX_ENTRIES or sum(item.file_size for item in archive.infolist()) > MAX_UNPACKED:
            raise ValueError("The themes repository is too large.")
        for item in archive.infolist():
            if not item.orig_filename.startswith(prefix):
                raise ValueError("The archive does not hold the commit asked for.")
            if item.is_dir():
                continue
            if (item.external_attr >> 16) & 0o170000 not in (0, stat.S_IFREG):
                continue  # a link is no file; the theme that needs it lacks it
            files[item.orig_filename[len(prefix):]] = archive.read(item)
    return files


class NothingYet(ValueError):
    """A themes repository that has nothing in it, or is not there."""


class GitHub:
    """The public repositories of a source, read without anything but their names."""
    def __init__(self, source, get=fetch, pauses=(1, 3)):
        self.source, self.get, self.pauses = source, get, pauses

    def ask(self, url, limit=8 * 1024 * 1024, absent=False):
        for pause in (*self.pauses, None):
            try:
                return self.get(url, limit, timeout=60)
            except HTTPError as error:
                if absent and error.code == 404:
                    return None
                raise
            except Exception as error:
                if pause is None or not connection_lost(error):
                    raise
                print(f"Connection lost ({error}), trying again")
                time.sleep(pause)

    def themes(self):
        name = self.source.themes
        try:
            commit = json.loads(self.ask(f"https://api.github.com/repos/{name}/commits/HEAD"))["sha"]
        except HTTPError as error:
            if error.code in (404, 409):  # there is no such repository, or it has no commit
                raise NothingYet(f"{name} has nothing in it") from None
            raise
        if not re.fullmatch(r"[0-9a-f]{40}", commit):
            raise ValueError("Unexpected commit.")
        data = self.ask(f"https://codeload.github.com/{name}/zip/{commit}", MAX_ARCHIVE)
        return read_archive(data, f"{name.split('/')[1]}-{commit}/"), commit

    def suite(self, tag, ref):
        """The suite at `ref`: its version of the theme contract, 0 for none, and with one its language tables."""
        name, folder, table = self.source.suite, self.source.languages, self.source.table
        raw = f"https://raw.githubusercontent.com/{name}/{ref}/"
        contract = CONTRACT.search((self.ask(raw + self.source.contract, absent=True) or b"").decode("utf-8", "replace"))
        suite = dict(tag=tag, contract=int(contract[1]) if contract else 0, tables={})
        if suite["contract"]:
            listing = json.loads(self.ask(f"https://api.github.com/repos/{name}/git/trees/{ref.removeprefix('refs/tags/')}:{folder}"))
            for entry in listing["tree"]:
                language = entry["path"].removesuffix(table)
                if language + table == entry["path"] and LANGUAGE.fullmatch(language):
                    suite["tables"][language] = load_table(self.ask(f"{raw}{folder}/{language}{table}"), table)
            if "en" not in suite["tables"]:
                raise ValueError(f"{tag} has no English texts.")
        return suite

    def main(self):
        """The suite's main branch, all of it at one commit."""
        commit = json.loads(self.ask(f"https://api.github.com/repos/{self.source.suite}/commits/{MAIN}"))["sha"]
        if not re.fullmatch(r"[0-9a-f]{40}", commit):
            raise ValueError("Unexpected commit.")
        print(f"The main branch of RFSuite for {self.source.system} at {commit}")
        return self.suite(MAIN, commit)

    def suites(self):
        """Every published release, newest first. One without the theme contract is named with contract 0, so
        that the apps can tell it from a suite that is no published release."""
        name, rows, page = self.source.suite, [], 0
        while len(rows) == 100 * page:
            page += 1
            rows += json.loads(self.ask(f"https://api.github.com/repos/{name}/releases?per_page=100&page={page}"))
        found = []
        for row in sorted((row for row in rows if not row.get("draft")), key=lambda row: row["published_at"], reverse=True):
            if TAG.fullmatch(row["tag_name"]):
                found.append(self.suite(row["tag_name"], "refs/tags/" + row["tag_name"]))
        return found


def write(source, dist, index, output):
    """The files first and the index last and in one step, so an index never names a file that is not there."""
    text = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
    for path, data in output.items():
        target = dist / valid_path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    listed = dist / (SYSTEMS[source.system].published + ".json")
    listed.with_suffix(".json.new").write_bytes(text)
    os.replace(listed.with_suffix(".json.new"), listed)


def keep_last(system):
    """The list the page has now, with its own date and its files: a deployment replaces everything, so they are
    fetched from there, each checked, when a new list cannot be made."""
    index, output = load_index(system), {}
    for theme in index["themes"]:
        for folder, entries in (("radio", theme["files"]), ("screenshots", theme["pictures"])):
            for entry in entries:
                output[f"{system.published}/{index['commit']}/{theme['id']}/{folder}/{entry['path']}"] = download(system, index, theme, folder, entry)
    return index, output


def publish(source, out):
    """False where there should be a list and is none."""
    system, title = SYSTEMS[source.system], f"::warning title=Dashboard themes for {source.system}::"
    try:
        github = GitHub(source)
        files, commit = github.themes()
        index, output, left_out = build(source, files, commit, github.suites(), main=github.main)
    except Exception as error:
        left_out = []
        try:
            index, output = keep_last(system)
        except Exception as last:
            if not system.announced and isinstance(error, NothingYet) and isinstance(last, HTTPError) and last.code == 404:
                print(f"Themes for {source.system}: none yet")
                return True
            print(f"{title}No new list ({error}), and not the last one either ({last}).")
            return False
        print(f"{title}No new list ({error}). The last one from {ADDRESS} is kept.")
    write(source, out, index, output)
    for line in left_out:
        print("left out:", line)
    with_contract = sum(1 for suite in index["suites"] if suite["contract"])
    print(f"Themes for {source.system}: {len(index['themes'])} at {index['commit']}; {len(index['suites'])} suite releases, {with_contract} of them with the theme contract")
    return True


def main():
    parser = argparse.ArgumentParser(description="Publishes the dashboard themes beside the page.")
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parent.parent / "dist")
    out = parser.parse_args().out
    status = 0
    for source in SOURCES:
        try:
            made = publish(source, out)
        except Exception as error:  # its files could not be written
            print(f"::warning title=Dashboard themes for {source.system}::{error}")
            made = False
        status = status if made else 1
    return status


if __name__ == "__main__":
    sys.exit(main())
