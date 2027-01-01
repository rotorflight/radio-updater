"""The dashboard themes of the themes repository, the desktop app's half of src/themes.ts: the list the page
build publishes (tools/theme_index.py), what a row offers, and the small writer that puts one theme into the
pilot's user folder. test/theme-cases.json holds the cases both must pass.

A theme has no journal. It is a few files, and RFSuite does not take a folder without init.lua for a theme: so
the record (installed.json) says "installing" first, init.lua is removed before anything else changes and comes
back last (and widget.lua beside it, see STARTS). An installation cut short leaves a folder the updater knows as its own and unfinished; installing the
theme again finishes it. Nothing outside the theme's own folder is written or removed."""
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
import json
import os
import re
import shutil
import threading
from typing import NamedTuple
from urllib.error import HTTPError
from urllib.parse import quote

from core import (HASH, TAG, Installer, SpaceError, cluster_size, compare_versions, fetch, from_card, identify, integer, read_text, recognise, sha,
                  space_needed, try_again, unique_paths, valid_path)
from diagnostics import debug, note, traced

ADDRESS = "https://radio-updater.rotorflight.org/"
ID = re.compile(r"[a-z0-9][a-z0-9-]{1,23}")
PLAIN = re.compile(r"[ -~]{1,200}")  # names of files: the same in every program and on every card
DATE = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", re.ASCII)
DOWNLOADS = 6
PICTURES = ["preflight.png", "inflight.png", "postflight.png"]
RECORD, ENTRY = "installed.json", "init.lua"
# What a dashboard starts a theme with: init.lua, and widget.lua where init.lua is missing or names no file for a
# phase. In this order they go, before anything else, and in the opposite one they come back, after everything else.
STARTS = [ENTRY, "widget.lua"]
# Where a theme has its texts that was tested on the suite's main branch, since no release has its contract yet. For RFSuite
# for Ethos; goes, with all that names it here, in src/themes.ts and in tools/theme_index.py, as soon as that suite has
# published a release with the theme contract and no theme's suite.tested is ["master"] any more.
MAIN = "master"
LARGEST = 2 ** 53 - 1  # what a whole number may be in the web page
MAX_INDEX, MAX_FILES, MAX_BYTES, MAX_RECORD = 8 * 1024 * 1024, 400, 1024 * 1024, 256 * 1024
NEW_USER, OLD_USER, ETHOS_USER = "SCRIPTS/RFSUITE/user", "SCRIPTS/TOOLS/rfsuite.user", "scripts/rfsuite.user"


class ThemeSystem(NamedTuple):
    """What differs between the themes of the two suites (the web page's ThemeSystem); the rest is one code for both."""
    name: str  # of the radio system
    package: str  # the suite they belong to
    published: str  # the list, <published>.json, and the folder of its files
    build: str | None  # the file that names a suite built from source; None where its version does
    english: bool  # a suite that names no language is an English one; else it is not known which one it is
    announced: bool  # pilots know of them. Else nothing is said while there is none to be had, whatever the reason
    experimental: bool  # one word above them says so


SYSTEMS = {system.name: system for system in (
    ThemeSystem("EdgeTX", "edgetx-suite", "themes", "SCRIPTS/RFSUITE/core/build.txt", True, True, False),
    ThemeSystem("Ethos", "ethos-suite", "themes-ethos", None, False, False, True))}


# ---- the list

def _text(value, longest=200):
    return isinstance(value, str) and 0 < len(value) <= longest


def _texts(value):
    return isinstance(value, list) and len(value) <= 200 and all(_text(item) for item in value)


def _records(value):
    if (not isinstance(value, list) or not 0 < len(value) <= MAX_FILES or not all(
            isinstance(file, dict) and isinstance(file.get("path"), str) and PLAIN.fullmatch(file["path"]) and integer(file.get("size"), 0, MAX_BYTES)
            and isinstance(file.get("sha256"), str) and HASH.fullmatch(file["sha256"]) for file in value)):
        return False
    unique_paths([file["path"] for file in value])
    return sum(file["size"] for file in value) <= MAX_BYTES


def reserved(path):
    """A name the updater, a browser or macOS writes to beside a theme's files, as a file or as a folder."""
    return any(name in (RECORD, ".ds_store") or name.startswith("._") or name.endswith(".crswap") for name in path.lower().split("/"))


def _found(value):
    if not isinstance(value, dict) or ("missing" in value) == ("texts" in value):
        return False
    if "missing" in value:
        return _texts(value["missing"])
    tables = value["texts"]
    return (isinstance(tables, dict) and "en" in tables and isinstance(value.get("partly"), list)
            and all(isinstance(table, dict) and all(isinstance(text, str) for text in table.values()) for table in tables.values()))


def _change(value):
    return isinstance(value, dict) and _text(value.get("version")) and _text(value.get("text"), 1000)


def validate_index(value):
    """The list as the page build writes it; anything else is refused as a whole. Only `about` and `changes` are words
    nothing depends on: one that is not as expected counts as not there, so that a list of later years still opens."""
    try:
        datetime.fromisoformat(value["generatedAt"])
        good = (value["format"] == 1 and value["format"] is not True and isinstance(value["themes"], list) and isinstance(value["suites"], list) and DATE.fullmatch(value["generatedAt"]) and re.fullmatch(r"[0-9a-f]{40}", value["commit"]) and len(value["themes"]) <= 1000
                and all(TAG.fullmatch(suite["tag"]) and integer(suite["contract"], 0, LARGEST) and integer(suite.get("contractFrom", 1), 0, LARGEST) for suite in value["suites"])
                and all(ID.fullmatch(theme["id"]) and _text(theme["name"]) and _text(theme["description"]) and _text(theme["version"])
                        and _texts(theme["maintainers"]) and integer(theme["contract"], 1, LARGEST) and _texts(theme["tested"])
                        and _texts(theme["resolutions"]) and isinstance(theme["maintained"], bool) and theme["status"] in ("active", "unmaintained") and integer(theme["size"], 0, LARGEST)
                        and _records(theme["files"]) and _records(theme["pictures"]) and [file["path"] for file in theme["pictures"]] == PICTURES
                        and any(file["path"] == ENTRY for file in theme["files"]) and not any(reserved(file["path"]) for file in theme["files"])
                        and all(map(_found, theme["suites"].values())) for theme in value["themes"])
                and len({theme["id"] for theme in value["themes"]}) == len(value["themes"]))
    except (KeyError, TypeError, AttributeError, ValueError):
        good = False
    if not good:
        raise ValueError("Invalid list of themes.")
    for theme in value["themes"]:
        if not _text(theme.get("about"), 3000):
            theme.pop("about", None)
        if not isinstance(theme.get("changes"), list) or not all(map(_change, theme["changes"])):
            theme.pop("changes", None)
    return value


def suite_on_card(system, store, info):
    """(version, language) of the suite on the card as the web page recognises it. The desktop app knows its own builds
    from source by their record; build.txt ("<16 hex digits>-<version>") names any other build (suiteBuildVersion in
    src/recognise.ts), and such a suite is no published release, whatever number lib/version.lua has."""
    installed = info["packages"].get(system.package)
    if not installed or not installed[0] or not system.build:
        return installed
    stamp = re.fullmatch(r"[0-9a-f]{16}-([0-9][0-9A-Za-z.-]{0,80})", (read_text(store, system.build) or "").strip())
    number = re.match(r"\d+\.\d+\.\d+", installed[0], re.ASCII)
    if stamp and (stamp[1].startswith(installed[0] + "-") or
                  number and stamp[1].startswith(number[0] + "-") and re.search(r"-[0-9a-f]{12}$", stamp[1])):
        return stamp[1], installed[1]
    return installed


def suite_uncertain(system, info):
    """Whether not everything about the suite on the card is known, its language for one."""
    installed = info["packages"].get(system.package)
    return system.package in info["uncertain"] or bool(installed and not installed[1] and not system.english)


def suite_release(index, installed, uncertain=False, contract=0):
    """The suite on the card: the published release of its version, unless the card names another version of the contract
    than the list does for it; else, where the card names one, a development build, whose tag is None. None when it is
    neither or not everything about it could be read. `installed`: (version, language) or None; `uncertain`:
    suite_uncertain() of it; `contract`: what the card names, 0 for nothing. A number published both as a release and as
    a snapshot is the release."""
    if not installed or not installed[0] or installed[0] == "unknown" or uncertain:
        return None
    for tag in ("release/" + installed[0], "snapshot/" + installed[0]):
        for suite in index["suites"]:
            if suite["tag"] == tag and (not contract or suite["contract"] == contract):
                return dict(suite, language=installed[1] or "en")
    return dict(tag=None, version=installed[0], contract=contract, language=installed[1] or "en") if contract else None


def version_on(suite):
    """The version of the suite a theme is offered for."""
    return suite["version"] if suite["tag"] is None else suite["tag"].split("/")[-1]


def _serves(suite, contract):
    return suite.get("contractFrom", 1) <= contract <= suite["contract"]


def needed_release(index, contract):
    """The oldest release a theme of that contract is made for, None while none is published. The list has the newest first."""
    return next((suite["tag"] for suite in reversed(index["suites"]) if _serves(suite, contract)), None)


def theme_texts(index, theme, tag):
    """What is put into a theme's files on a suite of that tag. For a development build, which has none, the newest release
    that serves the theme and has all its texts, else the main branch: the texts need not be those of the build, they only
    have to be there. One too old for the theme has texts for it as well, which are not taken."""
    tags = [tag] if tag is not None else [*(suite["tag"] for suite in index["suites"] if _serves(suite, theme["contract"])), MAIN]
    found = [theme["suites"].get(name) or {} for name in tags]
    return next((entry for entry in found if "texts" in entry), found[-1])


# ---- what a row offers

def theme_language(found, language):
    """The language a theme's texts are put in: the suite's, else English."""
    return language if language in ((found or {}).get("texts") or {}) else "en"


def theme_warnings(offer):
    """What the pilot is told once more before the theme is installed: it is made for a newer suite, or for an older one."""
    return [note for note in offer["notes"] if note in ("newer", "older")]


def theme_offer(index, theme, suite, installed):
    """What a row offers and says (the web page's themeOffer). `theme`: as the list has it, None for an installed
    one it no longer has. `suite`: None when no theme can be installed on this card, whatever the reason; what is
    installed can still be removed. `installed`: {"record": ...}, the record None for the pilot's own theme."""
    record = installed["record"] if installed else None
    state = ("new" if not installed else "own" if not record else "unfinished" if record["state"] != "installed"
             else "gone" if not theme else "current")
    offer = dict(state=state, action=None, remove=record is not None, notes=[])
    if not theme:
        return offer
    if theme["status"] == "unmaintained":
        offer["notes"].append("unmaintained")
    if not suite:
        return offer
    found, newer = theme_texts(index, theme, suite["tag"]), theme["contract"] > suite["contract"]
    if not suite["contract"] or "texts" not in found:
        offer["notes"].insert(0, "contract" if newer else "texts")
        return offer
    if newer:
        offer["notes"].insert(0, "newer")
    elif theme["contract"] < suite.get("contractFrom", 1):
        offer["notes"].insert(0, "older")
    # A newer suite goes on serving the theme: the contract says so. Of a development build the word above the themes says it.
    elif suite["tag"] is not None and all((compare_versions(tag.split("/")[-1], version_on(suite)) or 0) > 0 for tag in theme["tested"]):
        offer["notes"].append("untested")
    language = theme_language(found, suite["language"])
    if language != suite["language"] or language in found["partly"]:
        offer["notes"].append("partly")
    if state != "current":
        offer["action"] = "install"
    elif (later := compare_versions(theme["version"], record["version"]) or 0) > 0:
        offer["state"] = offer["action"] = "update"
    elif later == 0 and record["language"] != language:
        offer["state"] = offer["action"] = "update"
        offer["notes"].append("language")
    return offer


def theme_place(offer, tick):
    """Whether a theme is ticked, and where it stands (the web page's themePlace): below its suite what the updater
    installed and what was chosen, among the further ones what it did not install, chosen or not. `tick`: as the pilot
    set it, None where nothing was chosen. An update is ticked until the pilot takes that away, as with a package,
    but for one that is not made for this suite. Whatever is ticked stands below the suite, so nothing is installed that is not in sight there."""
    return dict(ticked=offer["action"] is not None and (offer["action"] == "update" and not theme_warnings(offer) if tick is None else tick),
                below=offer["remove"] or bool(tick), further=not offer["remove"])


def theme_news(theme, offer, record):
    """What is new in a theme (the web page's themeNews): (since, changes), with an update all since the version on
    the card, else (None, the last three versions)."""
    changes = theme.get("changes") or []
    newer = [change for change in changes if (compare_versions(change["version"], record["version"]) or 0) > 0] if offer["action"] == "update" else []
    return (record["version"], newer) if newer else (None, changes[:3])


# ---- the texts

START = "@i18n"
MARKER = re.compile(r"@i18n\([^()@]*\)(?::upper\(\))?@")


def put_texts_in(data, table):
    """A Lua file with its translation markers replaced. A marker never reaches the card: one without a text
    stops it."""
    source = data.decode("utf-8")
    if START not in source:
        return data
    result = MARKER.sub(lambda match: table.get(match[0], match[0]), source)
    if START in result:
        raise ValueError("A text of the theme is missing.")
    return result.encode("utf-8")


# ---- downloads

class ThemesChanged(ValueError):
    """What was published when the list was loaded is no longer there: the list has to be loaded again."""
    def __init__(self):
        super().__init__("The published themes have changed.")


def load_index(system, address=ADDRESS, stopped=lambda: None):
    stopped()
    return validate_index(json.loads(try_again(lambda: fetch(address + system.published + ".json", MAX_INDEX), ("status.listRetry", {}), stopped,
                                               note if system.announced else debug)))


def download(system, index, theme, folder, file, address=ADDRESS, stopped=lambda: None):
    """One published file of a theme, checked. `folder`: "radio" or "screenshots"."""
    url = address + "/".join(quote(part) for part in (system.published, index["commit"], theme["id"], folder, *file["path"].split("/")))
    try:
        data = try_again(lambda: fetch(url, file["size"]), ("status.downloadRetry", {"asset": file["path"]}), stopped)
    except HTTPError as error:
        if error.code == 404:
            raise ThemesChanged() from None
        raise
    if len(data) != file["size"] or sha(data) != file["sha256"]:
        raise ValueError(f"File verification failed: {file['path']}")
    return data


def prepare_theme(system, index, theme, suite, address=ADDRESS, progress=lambda *_: None, stopped=lambda: None):
    """Every file of a theme, checked, with its texts put in: complete before the card is touched."""
    found = theme_texts(index, theme, suite["tag"])
    if "texts" not in found:
        raise ValueError("A text of the theme is missing.")
    table, total = found["texts"][theme_language(found, suite["language"])], len(theme["files"])

    ended = threading.Event()  # one that fails, or a Cancel, ends the others with their file

    def get(file):
        if ended.is_set():
            return None
        try:
            stopped()
            data = download(system, index, theme, "radio", file, address, stopped)
            if file["path"].lower().endswith(".lua"):
                data = put_texts_in(data, table)
            return dict(path=file["path"], size=len(data), sha256=sha(data), data=data)
        except BaseException:
            ended.set()
            raise
    progress("Downloading theme", 0, total, "")
    files = []
    # A theme can have hundreds of small pictures: a few at a time.
    with ThreadPoolExecutor(DOWNLOADS) as workers:
        for done in as_completed([workers.submit(get, file) for file in theme["files"]]):
            if done.result():
                files.append(done.result())
                progress("Downloading theme", len(files), total, files[-1]["path"])
    order = {file["path"]: at for at, file in enumerate(theme["files"])}
    return sorted(files, key=lambda file: order[file["path"]])


# ---- the card

def themes_folder(system, store):
    """The folder RFSuite reads the pilot's themes from: on Ethos always the same, on EdgeTX by its own rule (its
    lib/require.lua), the old user folder while it is there and the new one does not say that the data was moved."""
    if system.name == "Ethos":
        return ETHOS_USER + "/dashboard"
    old = store.kind(OLD_USER) == "directory" and store.kind(NEW_USER + "/moved.txt") != "file"
    return (OLD_USER if old else NEW_USER) + "/dashboard"


def _read_record(data, folder):
    if not data or len(data) > MAX_RECORD:
        return None
    try:
        value = json.loads(data)
        if (value["format"] == 1 and value["format"] is not True and value["state"] in ("installing", "installed") and value["id"] == folder.lower() and ID.fullmatch(value["id"])
                and all(_text(value[name]) for name in ("name", "version", "suite", "language")) and re.fullmatch(r"[0-9a-f]{40}", value["commit"])
                and _records(value["files"]) and any(file["path"] == ENTRY for file in value["files"])
                and not any(reserved(file["path"]) for file in value["files"])):
            return value
    except (KeyError, TypeError, ValueError, RecursionError):
        pass
    return None


def _own_name(name):
    """The name a companion file of macOS ("._name") belongs to, else the name itself."""
    return name.lower().removeprefix("._")


def _left_by_the_system(path, known, there=None):
    """Left there by macOS or by a writer beside a file or folder of the theme, not by the pilot. `known`: what the
    theme's record names, in small letters; `there`: what else is in the folder, which macOS adds to as well."""
    folder, _, name = path.lower().rpartition("/")
    folder, owner = folder + "/" if folder else "", _own_name(name)
    return (owner == ".ds_store" or owner != name and folder + owner in {*known, *(there or ())}
            or name.endswith(".crswap") and folder + owner.removesuffix(".crswap") in known)


def _known_files(record):
    """What a record says of the files in the folder: those of its version, and while an installation is unfinished
    what was there before it."""
    if not record:
        return []
    before = record.get("before") if record["state"] == "installing" else None
    return record["files"] + [file for file in before if isinstance(file, dict) and isinstance(file.get("path"), str) and isinstance(file.get("sha256"), str)
                              ] if isinstance(before, list) else record["files"]


def _look_at(store, base, folder):
    """`data`: what the record was read from, None when there is none."""
    entries = store.list(f"{base}/{folder}")
    data = store.read(f"{base}/{folder}/{RECORD}") if any(name.lower() == RECORD and kind == "file" for name, kind in entries) else None
    record = _read_record(data, folder)
    # Nothing but what an installation leaves that was cut short before its record had any content.
    if not record and not data and all(kind == "file" and _own_name(name) in (RECORD, RECORD + ".crswap", ".ds_store") for name, kind in entries):
        return None
    return dict(folder=folder, record=record, data=data)


def installed_themes(system, store):
    """The pilot's themes by the name of their folder in small letters."""
    base = themes_folder(system, store)
    if store.kind(base) != "directory":
        return {}
    found = {}
    for name, kind in store.list(base):
        theme = _look_at(store, base, name) if kind == "directory" and not name.startswith(".") else None
        if theme:
            found[name.lower()] = dict(folder=theme["folder"], record=theme["record"])
    return found


def _walk(store, root):
    """Everything in a theme's folder, relative to it; the folders with the deepest first."""
    files, folders, pending = [], [], [""]
    while pending:
        at = pending.pop()
        for name, kind in store.list(f"{root}/{at}" if at else root):
            path = f"{at}/{name}" if at else name
            if kind == "directory":
                folders.insert(0, path)
                pending.append(path)
            else:
                files.append(path)
    return files, folders


def _look(store, base, theme):
    """(question, record, present): `present` is every file in the folder but the record and what the system left."""
    root = f"{base}/{theme}"
    kind = store.kind(root)
    if kind is None:
        return None, None, []
    if kind != "directory":
        raise ValueError(f"A file blocks a directory: {root}")
    found = _look_at(store, base, theme)
    if not found:
        return None, None, []
    record = found["record"]
    whole = record and record["state"] == "installed"
    files, folders = _walk(store, root)
    known = {(file["path"].lower(), file["sha256"]) for file in _known_files(record)}
    names, there = {RECORD, *(path for path, _ in known)} if record else set(), {path.lower() for path in files + folders}
    made = {file["path"].lower() for file in record["files"]} if record else set()
    # The record as it was read above: another one by now must not be in the state while this one is compared.
    state, found, changed, present = [root, None if found["data"] is None else sha(found["data"])], set(), False, []
    for path in sorted(files):
        if path.lower() == RECORD or _left_by_the_system(path, names, there):
            continue
        data = store.read(f"{root}/{path}")
        if data is None:
            raise ValueError(f"File changed during read: {root}/{path}")
        state += [path, sha(data)]
        present.append(dict(path=path, size=len(data), sha256=state[-1]))
        if (path.lower(), state[-1]) in known:
            found.add(path.lower())
        # Cut short, a file may be of the old or the new version, not there yet, or one of the new version made and not filled.
        elif whole or data or path.lower() not in made:
            changed = True
    if whole and found != names - {RECORD}:
        changed = True
    return ("own" if not record else "changed" if changed else None, sha(json.dumps(state).encode())), record, present


CHANGED = "The theme's folder has changed. Read the card again."


def theme_question(system, store, theme, *shown):
    """What the pilot has to be asked before a theme's folder is replaced or removed: ("own", state) when the updater
    did not install what is there, ("changed", state) when a file of it was changed, added or deleted since, (None,
    state) when it is as the updater left it. `state` stands for the folder and every file in it, the record too: a
    yes is for that and nothing else. None as a whole: there is no theme. `shown`: the record of the installation the
    pilot was shown, None for no such; another one by now is not what was meant."""
    question, record, _ = _look(store, themes_folder(system, store), theme)
    if shown and record != shown[0]:
        raise ValueError(CHANGED)
    return question


class ThemeInstaller:
    """One action on one theme. `progress`: as an Installer's, but nothing here can be cancelled: once it writes, it
    runs to its end."""
    def __init__(self, system, policies, store, progress=lambda *_: None):
        self.system, self.installer, self.store, self.progress = system, Installer(policies, store), store, progress

    def _begin(self, theme, agreed, index=None, suite=None):
        """`index` and `suite`: what an installation was prepared for."""
        if not ID.fullmatch(theme):
            raise ValueError("Invalid theme.")
        card = recognise(self.store) if suite else identify(self.store)
        if card["system"] != self.system.name:
            raise ValueError(f"Select the root of a {self.system.name} radio card.")
        if self.installer.pending():
            raise ValueError("Finish or cancel the existing updater transaction first.")
        if suite:  # another updater may have changed it since
            if suite_uncertain(self.system, card):
                raise ValueError("Not everything about RFSuite on the card could be read. Read the card again.")
            now = suite_release(index, suite_on_card(self.system, self.store, card), contract=card["contracts"].get(self.system.package, 0))

            def said(one):  # the card says the version, not whether that was a release or a snapshot
                return version_on(one), one["tag"] is None, one["contract"], one["language"]
            if not now or said(now) != said(suite):
                raise ValueError("RFSuite on the card has changed. Read the card again.")
        base = themes_folder(self.system, self.store)
        question, record, present = _look(self.store, base, theme)
        # The answer was for what was there when the pilot was asked.
        if question != agreed:
            raise ValueError(CHANGED)
        return f"{base}/{theme}", record, present

    def _write(self, path, data):
        """Beside its place under the browser's name for that (see _left_by_the_system), then renamed. The store's own
        way goes through a folder in RFUPDATE, which a package installation of another updater may be using."""
        def write():
            with from_card():
                place = self.store.resolve(path, True)
                beside = self.store.resolve(path + ".crswap", True)
                beside.unlink(missing_ok=True)
                with open(beside, "xb", opener=os.open) as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
                self.store.check_root()
                os.replace(beside, place)
        if self.store.kind(path) == "directory":
            raise ValueError(f"A directory blocks a file: {path}")
        traced(f"write {path} ({len(data)} bytes)", write)
        if self.store.read(path) != data:
            raise ValueError(f"File verification failed: {path}")

    @staticmethod
    def _bytes(record):
        return json.dumps(record, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    def _record(self, root, record):
        self._write(f"{root}/{RECORD}", self._bytes(record))

    def _unfinished(self, record, present):
        """The record with "installing" and with what was there before as far as it is of another version: after a cut
        nothing of that is asked about again. A pilot's own folder could have more than a record can hold; then it is."""
        rest = dict({name: value for name, value in record.items() if name != "before"}, state="installing")
        own = {(file["path"].lower(), file["sha256"]) for file in record["files"]}
        before = [file for file in present if (file["path"].lower(), file["sha256"]) not in own]
        full = dict(rest, before=before)
        return full if before and _read_record(self._bytes(full), record["id"]) else rest

    def _clear(self, root):
        """Empties a theme's folder but for its record; the files it is started with go first, so that RFSuite takes
        the rest for no theme."""
        for name in STARTS:
            if self.store.kind(f"{root}/{name}") == "file":
                self.store.remove(f"{root}/{name}")
        files, folders = _walk(self.store, root)
        for path in files:
            # A companion file may have gone with the file it belongs to.
            if path.lower() != RECORD and self.store.kind(f"{root}/{path}"):
                self.store.remove(f"{root}/{path}")
        for path in folders:
            self.store.remove(f"{root}/{path}")

    def install(self, index, theme, suite, files, agreed):
        """`agreed`: what theme_question() gave before the pilot said yes."""
        def work():
            root, _, present = self._begin(theme["id"], agreed, index, suite)
            unique_paths([file["path"] for file in files])
            for file in files:
                valid_path(f"{root}/{file['path']}")
            language = theme_language(theme_texts(index, theme, suite["tag"]), suite["language"])
            record = dict(format=1, state="installing", id=theme["id"], name=theme["name"], version=theme["version"], commit=index["commit"],
                          suite=suite["tag"] or suite["version"], language=language, files=[{name: file[name] for name in ("path", "size", "sha256")} for file in files])
            if not _read_record(self._bytes(record), theme["id"]):  # what the updater could not read again would be taken for the pilot's own
                raise ValueError("This theme cannot be installed: its files are too many or too large.")
            with from_card():
                cluster = cluster_size(self.store.root)
                # What is in the folder goes before the first file of the theme is written.
                free = shutil.disk_usage(self.store.root).free + space_needed([self.store.size(f"{root}/{path}") or 0 for path in _walk(self.store, root)[0]], cluster)
                needed = space_needed([file["size"] for file in files] + 2 * [len(self._bytes(record))], cluster)
            if free < needed:
                raise SpaceError(needed, free)
            total = len(files) + 2
            self.progress("Installing theme", 0, total, RECORD)
            self._record(root, self._unfinished(record, present))
            self._clear(root)
            for done, file in enumerate(sorted(files, key=lambda file: -STARTS.index(file["path"].lower()) if file["path"].lower() in STARTS else -len(STARTS)), 1):
                debug(f"theme {theme['id']}: {file['path']}")
                self.progress("Installing theme", done, total, file["path"])
                self._write(f"{root}/{file['path']}", file["data"])
            self.progress("Installing theme", total - 1, total, RECORD)
            self._record(root, dict(record, state="installed"))
            self.progress("Installing theme", total, total, "")
            note(f"Theme installed: {root} {theme['version']} ({language}, {record['suite']})")
        traced(f"installing theme {theme['id']}", work)

    def remove(self, theme, agreed):
        """Removes a theme the updater installed; its record goes last, so a removal cut short is known as unfinished
        and can be done again."""
        if agreed and agreed[0] == "own":
            raise ValueError("Refusing to remove a theme the updater did not install.")

        def work():
            root, record, present = self._begin(theme, agreed)
            self.progress("Removing theme", 0, 1, "")
            if not record:
                return
            self._record(root, self._unfinished(record, present))
            self._clear(root)
            self.store.remove(f"{root}/{RECORD}")
            for name, kind in self.store.list(root):  # the companion of the record, on another computer than a Mac
                if kind == "file" and _left_by_the_system(name, {RECORD}):
                    self.store.remove(f"{root}/{name}")
            if not self.store.list(root):
                self.store.remove(root)
            self.progress("Removing theme", 1, 1, "")
            note(f"Theme removed: {root}")
        traced(f"removing theme {theme}", work)
