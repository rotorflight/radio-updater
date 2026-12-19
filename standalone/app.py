"""Rotorflight's portable Python desktop updater."""
from datetime import datetime
from pathlib import Path
import json
import os
import queue
import tempfile
import sys
import threading
import tkinter as tk
from tkinter import filedialog, messagebox, simpledialog, ttk

from core import CardStore, Catalogue, Installer, MAX_ARCHIVE, DEVELOPMENT_BUILDER, recognise
from development import Branch, download_and_build, local_development_release
from development_ui import DevelopmentDialog, confirm_translation_warnings


def catalogue_path():
    root = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[1]))
    return root / "dist" / "catalog.json"


def version_label(path=None):
    """The label written by the build (npm run build): X.Y.Z on a release, X.Y.Z+commit otherwise."""
    path = path or catalogue_path().with_name("version.json")
    try:
        return json.loads(path.read_text(encoding="utf-8"))["label"]
    except (OSError, ValueError, KeyError, TypeError):
        return "(version unknown, run npm run build)"


def read_zip(path):
    with open(path, "rb") as handle:
        data = handle.read(MAX_ARCHIVE + 1)
    if len(data) > MAX_ARCHIVE:
        raise ValueError("ZIP exceeds its allowed size.")
    return data


class PackageRow:
    def __init__(self, parent, index, policy, changed):
        self.policy = policy
        self.releases = []
        self.checked = tk.BooleanVar()
        self.status = tk.StringVar(value=policy["system"])
        self.frame = ttk.Frame(parent, padding=(5, 6))
        self.frame.grid(row=index, column=0, sticky="ew")
        self.frame.columnconfigure(3, weight=1)
        self.check = ttk.Checkbutton(self.frame, text=policy["name"], variable=self.checked, command=changed)
        self.check.grid(row=0, column=0, columnspan=3, sticky="w")
        ttk.Label(self.frame, textvariable=self.status).grid(row=0, column=3, sticky="e")
        self.tracks, self.versions, self.languages = [
            ttk.Combobox(self.frame, state="readonly", width=19) for _ in range(3)]
        for col, (label, field, callback) in enumerate((
                ("Build channel", self.tracks, self.change_track),
                ("Version", self.versions, self.change_version),
                ("Language", self.languages, changed))):
            ttk.Label(self.frame, text=label).grid(row=1, column=col, sticky="w", pady=(3, 0), padx=(0, 7))
            field.grid(row=2, column=col, sticky="ew", padx=(0, 7))
            field.bind("<<ComboboxSelected>>", lambda _event, action=callback: action())
        self.changed = changed

    def load(self, releases, installed, compatible):
        old = self.selected()
        self.releases = [release for release in releases if release["packageId"] == self.policy["id"]]
        self.status.set(f"Installed: {installed[0]}" if installed else "Not installed" if compatible else self.policy["system"])
        tracks = tuple(dict.fromkeys(r["channel"] for r in self.releases))
        self.tracks["values"] = tracks
        self.tracks.set(old["channel"] if old and old["channel"] in tracks else tracks[0] if tracks else "")
        self.change_track(old=old, language=installed[1] if installed else None)

    def change_track(self, old=None, language=None):
        rows = [r for r in self.releases if r["channel"] == self.tracks.get()]
        tags = tuple(dict.fromkeys(r["tag"] for r in rows))
        self.versions["values"] = tags
        self.versions.set(old["tag"] if old and old["tag"] in tags else tags[0] if tags else "")
        self.change_version(language=language or (old["language"] if old else None))

    def change_version(self, language=None):
        rows = [r for r in self.releases if r["tag"] == self.versions.get()]
        languages = tuple(dict.fromkeys(r["language"] for r in rows))
        self.languages["values"] = languages
        self.languages.set(next((lang for lang in (language, self.languages.get(), "en", "all")
                                 if lang in languages), languages[0] if languages else ""))
        self.changed()

    def selected(self):
        return next((r for r in self.releases if r["tag"] == self.versions.get() and
                     r["language"] == self.languages.get()), None)

    def enable(self, enabled):
        self.check.configure(state="normal" if enabled else "disabled")
        for field in (self.tracks, self.versions, self.languages):
            field.configure(state="readonly" if enabled else "disabled")


class App:
    def __init__(self, root, catalog):
        self.root, self.catalog = root, catalog
        self.store = None
        self.info = None
        self.pending = None
        self.busy = False
        self.events = queue.Queue()
        self.last_phase = ""
        self.development_dialog = None
        root.title("Rotorflight Updater " + version_label())
        root.geometry("860x720")
        root.minsize(760, 650)
        root.protocol("WM_DELETE_WINDOW", self.close)
        panel = ttk.Frame(root, padding=18)
        panel.pack(fill="both", expand=True)
        ttk.Label(panel, text="Rotorflight software updater", font=("TkDefaultFont", 20, "bold")).pack(anchor="w")
        ttk.Label(panel, text="EdgeTX and Ethos radio SD cards").pack(anchor="w", pady=(0, 9))
        card = ttk.LabelFrame(panel, text="Radio card", padding=8)
        card.pack(fill="x")
        self.card_label = tk.StringVar(value="Choose the root of your radio SD card.")
        ttk.Label(card, textvariable=self.card_label, wraplength=670).pack(side="left", fill="x", expand=True)
        self.choose = ttk.Button(card, text="Choose card", command=self.choose_card)
        self.choose.pack(side="right")
        group = ttk.LabelFrame(panel, text="Available packages", padding=5)
        group.pack(fill="x", pady=(9, 0))
        group.columnconfigure(0, weight=1)
        self.rows = []
        for i, policy in enumerate(catalog.policies.values()):
            self.rows.append(PackageRow(group, i, policy, self.availability))
        actions = ttk.Frame(panel)
        actions.pack(fill="x", pady=6)
        self.refresh_button = ttk.Button(actions, text="Refresh releases", command=self.refresh)
        self.refresh_button.pack(side="left")
        self.development_button = ttk.Button(actions, text="Master / Branches", command=self.open_development)
        self.development_button.pack(side="left", padx=5)
        self.install_button = ttk.Button(actions, text="Install selected", command=self.install)
        self.install_button.pack(side="right")
        self.download_button = ttk.Button(actions, text="Save verified ZIP", command=self.save_zip)
        self.download_button.pack(side="right", padx=5)
        self.source = tk.StringVar(value=catalog.source)
        ttk.Label(actions, textvariable=self.source).pack(side="left", padx=12)
        local = ttk.LabelFrame(panel, text="Local ZIP and interrupted installation", padding=6)
        local.pack(fill="x")
        self.local_package = ttk.Combobox(local, values=list(catalog.policies), state="readonly", width=20)
        self.local_package.set(next(iter(catalog.policies)))
        self.local_package.pack(side="left", padx=(0, 5))
        self.local_button = ttk.Button(local, text="Install local ZIP", command=self.install_local)
        self.local_button.pack(side="left")
        self.resume_button = ttk.Button(local, text="Resume", command=lambda: self.resume(False))
        self.resume_button.pack(side="left", padx=5)
        self.repair_button = ttk.Button(local, text="Resume with ZIP", command=lambda: self.resume(True))
        self.repair_button.pack(side="left")
        self.cancel_button = ttk.Button(local, text="Cancel pending", command=self.cancel)
        self.cancel_button.pack(side="left", padx=5)
        self.status = tk.StringVar(value="Ready")
        ttk.Label(panel, textvariable=self.status, wraplength=810).pack(fill="x", pady=(8, 2))
        self.progress = ttk.Progressbar(panel, mode="determinate")
        self.progress.pack(fill="x")
        log_frame = ttk.LabelFrame(panel, text="Activity", padding=5)
        log_frame.pack(fill="both", expand=True, pady=(8, 0))
        self.log = tk.Text(log_frame, height=5, state="disabled", wrap="word")
        self.log.pack(side="left", fill="both", expand=True)
        ttk.Button(log_frame, text="Save log", command=self.save_log).pack(side="right", anchor="n", padx=4)
        self.render()
        root.after(100, self.poll)
        root.after(200, self.refresh)

    def log_line(self, text):
        self.log.configure(state="normal")
        self.log.insert("end", f"[{datetime.now():%H:%M:%S}] {text}\n")
        self.log.see("end")
        self.log.configure(state="disabled")

    def save_log(self):
        path = filedialog.asksaveasfilename(defaultextension=".txt", filetypes=[("Text log", "*.txt")])
        if path:
            try:
                Path(path).write_text(self.log.get("1.0", "end-1c"), encoding="utf-8")
            except OSError as error:
                messagebox.showerror("Save log", str(error))

    def report(self, phase, done, total, detail):
        self.events.put(("progress", (phase, done, total, detail)))

    def worker(self, action, callback=None):
        if self.busy:
            return
        self.busy = True
        self.last_phase = ""
        self.availability()
        def execute():
            try:
                result = action()
                self.events.put(("done", (callback, result)))
            except Exception as error:
                self.events.put(("error", str(error)))
        threading.Thread(target=execute, daemon=True).start()

    def poll(self):
        try:
            while True:
                event, value = self.events.get_nowait()
                if event == "progress":
                    phase, done, total, detail = value
                    if phase != self.last_phase:
                        self.log_line(phase)
                        self.last_phase = phase
                    self.status.set(f"{phase} ({done}/{total})" + (f" — {detail}" if detail else ""))
                    self.progress.configure(maximum=max(1, total), value=done)
                else:
                    self.busy = False
                    if event == "error":
                        self.status.set(value)
                        self.log_line(value)
                        messagebox.showerror("Rotorflight Updater", value)
                        self.inspect()
                    else:
                        callback, result = value
                        if callback:
                            callback(result)
                        self.inspect()
                    self.availability()
        except queue.Empty:
            pass
        self.root.after(70, self.poll)

    def refresh(self):
        self.status.set("Loading GitHub releases…")
        def refresh_catalogue():
            try:
                return self.catalog.refresh(), None
            except Exception as error:
                return self.catalog.releases, str(error)
        def loaded(result):
            releases, error = result
            self.source.set(self.catalog.source + f" | {len(releases)} packages")
            self.log_line(f"{self.catalog.source}: {len(releases)} packages")
            if error:
                self.status.set("GitHub unavailable. Local ZIPs remain available.")
                self.log_line(error)
            else:
                self.status.set("Release catalogue updated.")
            self.render()
        self.worker(refresh_catalogue, loaded)

    def choose_card(self):
        path = filedialog.askdirectory(title="Choose the root of your radio SD card")
        if path:
            try:
                candidate = CardStore(path)
                info = recognise(candidate)
                if info["system"] == "unknown":
                    raise ValueError("Select the root of an EdgeTX or Ethos radio SD card.")
                pending = Installer(self.catalog.policies, candidate).pending()
                self.store, self.info, self.pending = candidate, info, pending
                self.log_line(f"Selected {path} ({info['system']})")
                self.render()
            except Exception as error:
                messagebox.showerror("Choose card", str(error))

    def inspect(self):
        if not self.store:
            return
        try:
            self.info = recognise(self.store)
            self.pending = Installer(self.catalog.policies, self.store).pending()
        except Exception as error:
            self.status.set(str(error))
            self.log_line(str(error))
            self.store, self.info, self.pending = None, None, None
        self.render()

    def compatible(self, package):
        return self.info is not None and self.info["system"] == self.catalog.policies[package]["system"]

    def render(self):
        if self.store and self.info:
            details = [str(self.store.root), self.info["system"], self.info["board"], self.info["firmware"]]
            self.card_label.set(" | ".join(x for x in details if x) +
                                (f" | Pending: {self.pending['phase']}" if self.pending else ""))
        else:
            self.card_label.set("Choose the root of your radio SD card.")
        for row in self.rows:
            package = row.policy["id"]
            installed = self.info["packages"].get(package) if self.info else None
            row.load(self.catalog.releases, installed, self.compatible(package))
        available = [p for p in self.catalog.policies if self.compatible(p)]
        self.local_package["values"] = available or list(self.catalog.policies)
        if available and self.local_package.get() not in available:
            self.local_package.set(available[0])
        self.availability()

    def availability(self):
        if not hasattr(self, "install_button"):
            return
        enabled = not self.busy
        ready = enabled and self.store is not None and self.pending is None
        for row in self.rows:
            row.enable(enabled and not self.pending and (not self.store or self.compatible(row.policy["id"])))
        def state(button, active):
            button.configure(state="normal" if active else "disabled")
        state(self.choose, enabled)
        state(self.refresh_button, enabled)
        state(self.development_button, enabled)
        state(self.install_button, ready and any(
            row.checked.get() and self.compatible(row.policy["id"]) and row.selected() and self.catalog.downloadable(row.selected()) for row in self.rows))
        state(self.download_button, enabled and sum(
            bool(row.checked.get() and row.selected() and self.catalog.downloadable(row.selected())) for row in self.rows) == 1)
        state(self.local_button, ready)
        state(self.resume_button, enabled and self.pending is not None)
        state(self.repair_button, enabled and self.pending is not None and self.pending["phase"] != "complete")
        state(self.cancel_button, enabled and self.pending is not None and self.pending["phase"] in ("staging", "ready"))
        self.local_package.configure(state="readonly" if ready else "disabled")

    def confirm(self, title):
        return messagebox.askyesno("Rotorflight Updater", f"{title}\n\nCard: {self.store.root}\nKeep the card connected until the update finishes.")

    def install(self):
        releases = [row.selected() for row in self.rows if row.checked.get() and self.compatible(row.policy["id"])]
        releases = [release for release in releases if release]
        if not releases or not self.confirm("Install " + ", ".join(r["asset"] for r in releases) + "?"):
            return
        installer = Installer(self.catalog.policies, self.store, self.report)
        def run():
            packages = []
            for release in releases:
                self.report("Downloading and verifying ZIP", 0, 1, release["asset"])
                packages.append((release, self.catalog.download(release)))
            for release, data in packages:
                installer.install(release, data)
        self.worker(run)

    def save_zip(self):
        releases = [row.selected() for row in self.rows if row.checked.get() and row.selected()]
        if len(releases) != 1:
            return
        release = releases[0]
        path = filedialog.asksaveasfilename(initialfile=release["asset"], defaultextension=".zip",
                                            filetypes=[("ZIP archive", "*.zip")])
        if path:
            def save():
                data = self.catalog.download(release)
                Path(path).write_bytes(data)
                return path
            self.worker(save, lambda result: self.log_line(f"Saved verified ZIP: {result}"))
    def install_local(self):
        package = self.local_package.get()
        if not self.compatible(package):
            return
        path = filedialog.askopenfilename(title="Choose local ZIP", filetypes=[("ZIP archive", "*.zip")])
        if not path:
            return
        expected = simpledialog.askstring("Install local ZIP", "Expected SHA-256 of the ZIP (64 hexadecimal characters):",
                                          parent=self.root)
        if expected and self.confirm(f"Install {Path(path).name}?"):
            installer = Installer(self.catalog.policies, self.store, self.report)
            def run():
                data = read_zip(path)
                return local_development_release(self.catalog.policies, package, path, data, expected), data

            def verified(result):
                release, data = result
                if confirm_translation_warnings(release, self.root):
                    self.worker(lambda: installer.install(release, data))
                else:
                    self.status.set("Development installation cancelled before card writes.")

            self.worker(run, verified)

    def resume(self, repair):
        if not self.pending:
            return
        tx = self.pending
        path = None
        original = tx["release"]
        remote = next((release for release in self.catalog.releases if release["packageId"] == original["packageId"]
                       and release["sha256"] == original["sha256"] and release["size"] == original["size"]
                       and self.catalog.downloadable(release)), None)
        source = original.get("sourceBuild")
        rebuild = source and source["builder"] == DEVELOPMENT_BUILDER and tx["phase"] == "staging"
        if repair or (tx["phase"] == "staging" and remote is None and not rebuild):
            path = filedialog.askopenfilename(title="Choose the original ZIP", filetypes=[("ZIP archive", "*.zip")])
            if not path:
                return
        detail = "Resume the interrupted installation?"
        if rebuild and not path:
            detail += "\nRebuild the original pinned commit " + source["commit"] + "."
        if self.confirm(detail):
            installer = Installer(self.catalog.policies, self.store, self.report)
            def run():
                if path:
                    data = read_zip(path)
                elif rebuild:
                    _, data = download_and_build(self.catalog.policies, original["packageId"],
                        Branch(source["branch"], source["commit"]), source["language"], self.report)
                elif tx["phase"] == "staging":
                    data = self.catalog.download(remote)
                else:
                    data = None
                installer.resume(data)
            self.worker(run)

    def cancel(self):
        if self.pending and self.confirm("Cancel the pending update and remove staging?"):
            installer = Installer(self.catalog.policies, self.store, self.report)
            self.worker(installer.cancel)

    def open_development(self):
        if self.busy:
            return
        if self.development_dialog and not self.development_dialog.closed:
            self.development_dialog.window.focus_set()
        else:
            self.development_dialog = DevelopmentDialog(self)
    def close(self):
        if self.busy:
            messagebox.showinfo("Rotorflight Updater", "Wait for the current operation to finish.")
        else:
            self.root.destroy()


def single_instance():
    """Hold an operating-system file lock for the lifetime of the app."""
    handle = open(Path(tempfile.gettempdir()) / "rotorflight-updater.lock", "a+b")
    handle.seek(0, 2)
    if handle.tell() == 0:
        handle.write(b"\0")
        handle.flush()
    handle.seek(0)
    try:
        if sys.platform == "win32":
            import msvcrt
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        handle.close()
        raise RuntimeError("Another Rotorflight Updater is running.")
    return handle

def main():
    hosted = next((arg.split("=", 1)[1] for arg in sys.argv[1:] if arg.startswith("--catalog-url=")), os.environ.get("ROTORFLIGHT_CATALOG_URL"))
    catalogue = Catalogue(catalogue_path(), hosted)
    root = tk.Tk()
    try:
        with single_instance():
            App(root, catalogue)
            root.mainloop()
    except RuntimeError as error:
        messagebox.showerror("Rotorflight Updater", str(error))
        root.destroy()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] in ("--self-test", "--self-test-development"):
        from self_test import smoke, smoke_development
        result = Path(sys.argv[2])
        try:
            check = smoke_development if sys.argv[1] == "--self-test-development" else smoke
            check(catalogue_path(), result)
        except Exception as error:
            result.write_text(str(error), encoding="utf-8")
            raise SystemExit(1)
    else:
        main()
