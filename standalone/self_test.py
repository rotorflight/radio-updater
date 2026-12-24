"""Regression and packaged executable checks for the native installer."""
import io
import json
import shutil
import os
from pathlib import Path
import tempfile
import time
import tkinter as tk
import unittest
from unittest.mock import patch
import zipfile

import core
from core import CardStore, Catalogue, Installer, local_release, prepare, recognise

CATALOGUE = Path(__file__).resolve().parents[1] / "dist" / "catalog.json"
SUITE = {
    "SCRIPTS/TOOLS/rfsuite.lua": "return 'SCRIPTS/RFSUITE/core'",
    "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 1\nM.MINOR = 0\nM.PATCH = 0",
    "SCRIPTS/RFSUITE/core/lib/feature.lua": "new code",
    "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "en"',
    "SCRIPTS/RFSUITE/user/preferences.ini": "should not overwrite",
    "SOUNDS/rf/new.wav": "new sound",
}
LUA = {"SCRIPTS/TOOLS/rf2.lua": "new entry", "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.0.0"',
       "SCRIPTS/RF2/settings.lua": "should not overwrite", "WIDGETS/RfTool/main.lua": "new widget"}
ETHOS = {"main.lua": 'major = 1\nminor = 0\nrevision = 0\nsuffix = ""',
         "lib/code.lua": "new code", "audio/en/new.wav": "sound"}
EDGE_CARD = {
    "RADIO/radio.yml": "board: TX16S\nsemver: 2.12.2",
    "MODELS/model.yml": "pilot model",
    "SCRIPTS/TOOLS/rfsuite.lua": "old entry",
    "SCRIPTS/TOOLS/rfsuite.luac": "old bytecode",
    "SCRIPTS/TOOLS/rfsuite-core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1",
    "SCRIPTS/TOOLS/rfsuite.user/preferences.ini": "old layout user",
    "SCRIPTS/RFSUITE/user/preferences.ini": "pilot settings",
    "SOUNDS/rf/custom.wav": "custom sound",
    "SCRIPTS/RF2/settings.lua": "rf2 settings",
    "SCRIPTS/RF2/old.lua": "old code",
}
ETHOS_CARD = {"radio.bin": "marker", "models/model.bin": "pilot model",
              "scripts/rfsuite/main.lua": "old entry", "scripts/rfsuite/lib/obsolete.lua": "old code",
              "scripts/other/main.lua": "other script"}


def archive(files):
    handle = io.BytesIO()
    with zipfile.ZipFile(handle, "w", compression=zipfile.ZIP_DEFLATED) as output:
        for path, data in files.items():
            output.writestr(path, data)
    return handle.getvalue()


def populate(root, files):
    for path, data in files.items():
        dest = root / path
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(data, encoding="utf-8")


class FaultStore(CardStore):
    """Fails a chosen write, rename or removal, and counts what reaches the card."""
    fault = None

    def __init__(self, root):
        super().__init__(root)
        self.writes, self.written, self.moves = [], 0, []

    def write(self, path, data):
        if self.fault and self.fault(path):
            raise OSError("Injected write failure")
        self.writes.append(path)
        self.written += len(data)
        super().write(path, data)

    def move(self, source, destination):
        if self.fault and self.fault(destination):
            raise OSError("Injected move failure")
        self.moves.append(destination)
        super().move(source, destination)


class NativeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        populate(self.root, EDGE_CARD)
        self.store = FaultStore(self.root)
        self.catalogue = Catalogue(CATALOGUE)
        self.installer = Installer(self.catalogue.policies, self.store)

    def tearDown(self):
        self.temp.cleanup()

    def install(self, package, files):
        data = archive(files)
        self.installer.install(local_release(package, "local.zip", data), data)

    def test_suite_preserves_pilot_files(self):
        self.install("edgetx-suite", SUITE)
        self.assertEqual(self.store.read("SCRIPTS/RFSUITE/core/lib/feature.lua"), b"new code")
        self.assertEqual(self.store.read("SCRIPTS/RFSUITE/user/preferences.ini"), b"pilot settings")
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/rfsuite.user/preferences.ini"), b"old layout user")
        self.assertEqual(self.store.read("SOUNDS/rf/custom.wav"), b"custom sound")
        self.assertEqual(self.store.read("MODELS/model.yml"), b"pilot model")
        self.assertIsNone(self.store.kind("SCRIPTS/TOOLS/rfsuite.luac"))
        self.assertIsNone(self.store.kind("SCRIPTS/TOOLS/rfsuite-core"))
        self.assertIsNone(self.installer.pending())
        self.assertEqual(recognise(self.store)["packages"]["edgetx-suite"], ("1.0.0", "en"))

    def test_lua_scripts_preserve_settings(self):
        self.install("lua-scripts", LUA)
        self.assertEqual(self.store.read("SCRIPTS/RF2/settings.lua"), b"rf2 settings")
        self.assertIsNone(self.store.kind("SCRIPTS/RF2/old.lua"))
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/rfsuite.lua"), b"old entry")

    def test_ethos(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            populate(root, ETHOS_CARD)
            store = CardStore(root)
            data = archive(ETHOS)
            Installer(self.catalogue.policies, store).install(local_release("ethos-suite", "local.zip", data), data)
            self.assertEqual(store.read("scripts/rfsuite/lib/code.lua"), b"new code")
            self.assertIsNone(store.kind("scripts/rfsuite/lib/obsolete.lua"))
            self.assertEqual(store.read("scripts/other/main.lua"), b"other script")
            self.assertEqual(store.read("models/model.bin"), b"pilot model")

    def test_invalid_archive_refused_without_writes(self):
        for bad in ("../MODELS/model.yml", "MODELS/model.yml", "SCRIPTS/RFSUITE/core/lib/FEATURE.lua"):
            with self.subTest(path=bad):
                data = archive(dict(SUITE, **{bad: "bad"}))
                with self.assertRaises(ValueError):
                    self.installer.install(local_release("edgetx-suite", "local.zip", data), data)
                self.assertIsNone(self.store.kind("RFUPDATE"))
                self.assertEqual(self.store.read("SCRIPTS/TOOLS/rfsuite.lua"), b"old entry")
        data = archive(SUITE)
        release = local_release("edgetx-suite", "local.zip", data)
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            self.installer.install(release, data + b"x")

    def test_stage_failure_then_resume(self):
        data = archive(SUITE)
        release = local_release("edgetx-suite", "local.zip", data)
        self.store.fault = lambda path: path.startswith("RFUPDATE/staging/") and path.endswith("feature.lua")
        with self.assertRaisesRegex(OSError, "Injected"):
            self.installer.install(release, data)
        self.assertEqual(self.installer.pending()["phase"], "staging")
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/rfsuite.lua"), b"old entry")
        self.store.fault = None
        with self.assertRaises(ValueError):
            self.installer.resume(data + b"x")
        self.installer.resume(data)
        self.assertEqual(self.store.read("SCRIPTS/RFSUITE/core/lib/feature.lua"), b"new code")
        self.assertIsNone(self.installer.pending())

    def test_apply_failure_resume_and_refuse_cancel(self):
        data = archive(SUITE)
        release = local_release("edgetx-suite", "local.zip", data)
        self.store.fault = lambda path: path == "SCRIPTS/RFSUITE/core/lib/feature.lua"
        with self.assertRaisesRegex(OSError, "Injected"):
            self.installer.install(release, data)
        self.assertEqual(self.installer.pending()["phase"], "applying")
        with self.assertRaises(ValueError):
            self.installer.cancel()
        self.store.fault = None
        self.installer.resume()
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/rfsuite.lua"), SUITE["SCRIPTS/TOOLS/rfsuite.lua"].encode())

    def test_capacity_failure_refuses_before_any_write(self):
        # The free space the system reports is what the check reads; a full card is simulated there.
        # Staging needs the space (files are then moved into place), so it is checked before the
        # first write and a full card is left exactly as it was.
        data = archive(SUITE)
        full = shutil.disk_usage(self.root)._replace(free=0)
        with patch.object(core.shutil, "disk_usage", return_value=full):
            with self.assertRaisesRegex(ValueError, "Not enough free space"):
                self.installer.install(local_release("edgetx-suite", "local.zip", data), data)
        self.assertEqual(self.store.writes, [])
        self.assertIsNone(self.store.kind("RFUPDATE"))
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/rfsuite.lua"), b"old entry")

    def test_foreign_state_refused(self):
        populate(self.root, {"RFUPDATE/foreign.txt": "keep"})
        with self.assertRaisesRegex(ValueError, "Unrecognised"):
            self.install("edgetx-suite", SUITE)
        self.assertEqual(self.store.read("RFUPDATE/foreign.txt"), b"keep")

    def assert_preflight_refuses(self, conflict):
        populate(self.root, {conflict: "pilot data"})
        data = archive(SUITE)
        with self.assertRaisesRegex(ValueError, "blocks"):
            self.installer.install(local_release("edgetx-suite", "local.zip", data), data)
        self.assertEqual(self.installer.pending()["phase"], "ready")
        self.assertEqual(self.store.read("SCRIPTS/TOOLS/rfsuite.lua"), b"old entry")
        self.assertEqual(self.store.read(conflict), b"pilot data")
        self.installer.cancel()
        self.assertIsNone(self.store.kind("RFUPDATE"))
        self.assertEqual(self.store.read(conflict), b"pilot data")

    def test_preflight_refuses_file_where_directory_goes(self):
        (self.root / "SOUNDS/rf/custom.wav").unlink()
        (self.root / "SOUNDS/rf").rmdir()
        self.assert_preflight_refuses("SOUNDS/rf")

    def test_preflight_refuses_directory_where_file_goes(self):
        self.assert_preflight_refuses("SOUNDS/rf/new.wav/pilot.txt")

    def test_orphan_scratch_folder_does_not_block(self):
        for orphan in ("RFUPDATE/native-writes/tmpabcd", "RFUPDATE/native-writes"):
            with self.subTest(orphan=orphan):
                with tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    populate(root, EDGE_CARD)
                    if orphan.endswith("tmpabcd"):
                        populate(root, {orphan: "partial journal"})
                    else:
                        (root / orphan).mkdir(parents=True)
                    store = CardStore(root)
                    installer = Installer(self.catalogue.policies, store)
                    self.assertIsNone(installer.pending())
                    data = archive(SUITE)
                    installer.install(local_release("edgetx-suite", "local.zip", data), data)
                    self.assertIsNone(store.kind("RFUPDATE"))

    def test_hosted_fallback_and_digest(self):
        release = self.catalogue.cached[0]
        package = CATALOGUE.parent / release["file"]
        if not package.is_file():
            self.skipTest("Real package ZIP is not cached.")
        source = json.loads(CATALOGUE.read_text(encoding="utf-8"))
        catalogue = Catalogue(CATALOGUE, "https://example.invalid/updater/")
        base = "https://example.invalid/updater/"
        def response(url, limit, timeout=20):
            if url == base + "catalog.json":
                return json.dumps(source).encode()
            if url == base + release["file"]:
                return package.read_bytes()
            if "/releases/assets/" in url:
                return json.dumps(dict(name=release["asset"], size=release["size"], digest="sha256:" + release["sha256"])).encode()
            raise OSError("GitHub offline")
        with patch("core.fetch", side_effect=response), patch("core.time.sleep"):
            self.assertEqual(len(catalogue.refresh()), len(source["releases"]))
            self.assertEqual(catalogue.source, "Hosted catalogue")
            self.assertEqual(catalogue.download(release), package.read_bytes())
    def test_real_archives(self):
        for package in self.catalogue.policies:
            release = next(r for r in self.catalogue.cached if r["packageId"] == package)
            path = CATALOGUE.parent / release["file"]
            if not path.is_file():
                self.skipTest("Real package ZIPs are not cached.")
            records, _, _ = prepare(self.catalogue.policies[package], release, path.read_bytes())
            self.assertGreater(len(records), 10)
            if os.environ.get("REAL_PACKAGES") == "1":
                with tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    populate(root, ETHOS_CARD if package == "ethos-suite" else EDGE_CARD)
                    store = CardStore(root)
                    installer = Installer(self.catalogue.policies, store)
                    installer.install(release, path.read_bytes())
                    self.assertIsNone(installer.pending())
                    self.assertIn(package, recognise(store)["packages"])
                    protected_path = "models/model.bin" if package == "ethos-suite" else "MODELS/model.yml"
                    self.assertEqual(store.read(protected_path), b"pilot model")


def smoke(catalogue_path, result):
    """Run from the actual windowed executable on a disposable directory."""
    from app import App
    catalog = Catalogue(catalogue_path)
    root = tk.Tk()
    root.withdraw()
    try:
        app = App(root, catalog)
        root.update_idletasks()
        if len(app.rows) != 3:
            raise RuntimeError("Package UI missing.")
        if "version unknown" in root.title():
            raise RuntimeError("Version label missing from the package.")
        import i18n
        if i18n.t("card.title") == "card.title" or any(not i18n.folder().joinpath(code + ".json").is_file() for code in i18n.languages):
            raise RuntimeError("Translations missing from the package.")
        if not catalogue_path.with_name("images").joinpath("favicon-192.png").is_file():
            raise RuntimeError("Icon missing from the package.")
        import ethos_usb
        import tls
        if not ethos_usb.available():
            raise RuntimeError("USB HID support missing from the package: " + str(ethos_usb.IMPORT_ERROR))
        if not tls.ACTIVE.startswith("operating system"):
            raise RuntimeError("System certificate store not in use: " + tls.ACTIVE)
    finally:
        root.destroy()
    catalog.refresh()
    release = next(r for r in catalog.releases if r["packageId"] == "lua-scripts" and r["channel"] == "release")
    data = catalog.download(release)
    with tempfile.TemporaryDirectory() as directory:
        card = Path(directory)
        populate(card, EDGE_CARD)
        store = CardStore(card)
        installer = Installer(catalog.policies, store)
        installer.install(release, data)
        assert store.read("SCRIPTS/RF2/settings.lua") == b"rf2 settings"
        assert store.read("MODELS/model.yml") == b"pilot model"
        assert installer.pending() is None
        assert recognise(store)["packages"]["lua-scripts"][0] != "unknown"
    result.write_text(json.dumps(dict(metadata=len(catalog.releases), installed=release["asset"],
                                      source=catalog.source, checks="UI, direct HTTPS, archive, install, protected data, journal cleanup")),
                      encoding="utf-8")


def smoke_development(catalogue_path, result):
    """Drive the actual Tkinter branch dialog on a disposable native card."""
    from app import App
    catalog = Catalogue(catalogue_path)
    root = tk.Tk()
    root.withdraw()
    errors, completed = [], []
    deadline = time.monotonic() + 150
    with tempfile.TemporaryDirectory() as directory:
        card = Path(directory)
        populate(card, EDGE_CARD)
        app = App(root, catalog)
        app.store = CardStore(card)
        app.info = recognise(app.store)
        app.render()
        targets = ["master", "RF-1.0.x"]
        stage = "open"
        chosen = None
        dialog = None

        def step():
            nonlocal stage, chosen, dialog
            try:
                if errors:
                    raise RuntimeError(errors[0])
                if time.monotonic() > deadline:
                    raise RuntimeError(f"Development UI test timed out at {stage}.")
                if not app.busy:
                    if stage == "open":
                        if not targets:
                            root.quit()
                            return
                        app.open_development()
                        dialog = app.development_dialog
                        dialog.window.withdraw()
                        package_name = next(name for name, key in dialog.packages.items() if key == "lua-scripts")
                        dialog.package.set(package_name)
                        dialog.load_branches()
                        stage = "select"
                    elif stage == "select" and dialog.branches:
                        target = targets[0]
                        label = next(label for label, branch in dialog.branches.items() if branch.name == target)
                        if not dialog.current_branch or dialog.current_branch.name != target:
                            dialog.branch.set(label)
                            dialog.choose_branch()
                        chosen = dialog.branches[label]
                        stage = "build"
                    elif stage == "build" and dialog.current_branch == chosen and dialog.languages:
                        dialog.language.set("all")
                        dialog.build(True)
                        stage = "installed"
                    elif stage == "installed" and dialog.closed:
                        info = recognise(app.store)
                        if (chosen.commit[:12] not in info["packages"]["lua-scripts"][0]
                                or Installer(catalog.policies, app.store).pending() is not None
                                or app.store.read("SCRIPTS/RF2/settings.lua") != b"rf2 settings"
                                or app.store.read("MODELS/model.yml") != b"pilot model"):
                            raise RuntimeError("Development UI installation verification failed.")
                        completed.append({"branch": targets.pop(0), "commit": chosen.commit})
                        stage = "open"
                root.after(100, step)
            except Exception as error:
                errors.append(str(error))
                root.quit()

        try:
            with patch("tkinter.messagebox.askyesno", return_value=True), \
                 patch("tkinter.messagebox.showerror", side_effect=lambda title, message, **kwargs: errors.append(message)):
                root.after(500, step)
                root.mainloop()
            if errors or len(completed) != 2:
                raise RuntimeError("; ".join(errors) or "Both development installations did not complete.")
            assert app.store.read("SCRIPTS/RF2/rf2.lua") is not None
            assert app.store.read("SCRIPTS/TOOLS/rf.lua") is not None
            result.write_text(json.dumps({"installed": completed, "checks": "actual branch dialog, pinned HTTPS source download, build, install, legacy coexistence, protected data, journal cleanup"}), encoding="utf-8")
        finally:
            root.destroy()

if __name__ == "__main__":
    unittest.main(verbosity=2)
