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

from core import (CardStore, Catalogue, Installer, MAX_ARCHIVE, DEVELOPMENT_BUILDER, empty_hint, preferred_release,
                  preselected, recognise, visible_releases, version_label as release_label)
import theme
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
    """One package, laid out like the web page's package card."""
    def __init__(self, app, parent, index, policy, changed):
        self.app = app
        self.policy = policy
        self.releases = []
        self.visible = []
        self.groups = {}
        self.language_codes = {}
        self.checked = tk.BooleanVar()
        self.touched = False
        self.status = tk.StringVar(value=policy["system"])
        self.hint = tk.StringVar()
        self.metadata = tk.StringVar()
        self.border = tk.Frame(parent, background=theme.LINE)
        self.border.grid(row=index, column=0, sticky="ew", pady=4)
        self.frame = ttk.Frame(self.border, style="Row.TFrame", padding=(12, 9))
        self.frame.pack(fill="x", padx=1, pady=1)
        self.frame.columnconfigure(0, weight=1)
        self.frame.columnconfigure(1, weight=1)
        self.check = ttk.Checkbutton(self.frame, text=policy["name"], variable=self.checked,
                                     command=self.ticked, style="Package.TCheckbutton")
        self.check.grid(row=0, column=0, sticky="w")
        ttk.Label(self.frame, textvariable=self.status, style="Muted.TLabel").grid(row=0, column=1, sticky="e")
        self.hint_label = ttk.Label(self.frame, textvariable=self.hint, style="Muted.TLabel", wraplength=480)
        self.versions, self.languages = [ttk.Combobox(self.frame, state="readonly", width=26) for _ in range(2)]
        self.version_label = ttk.Label(self.frame, text="Version", style="Panel.TLabel")
        self.language_label = ttk.Label(self.frame, text="Language", style="Panel.TLabel")
        self.versions.bind("<<ComboboxSelected>>", lambda _event: self.change_version())
        self.languages.bind("<<ComboboxSelected>>", lambda _event: self.change_language())
        self.footer = ttk.Frame(self.frame, style="Row.TFrame")
        ttk.Label(self.footer, textvariable=self.metadata, style="Muted.TLabel").pack(side="left")
        self.download = ttk.Button(self.footer, text="Download verified ZIP", command=lambda: app.save_zip(self))
        self.download.pack(side="right")
        self.changed = changed

    def ticked(self):
        self.touched = True
        self.changed()

    def load(self, releases, installed, compatible, include_test):
        old = self.selected()
        self.releases = [release for release in releases if release["packageId"] == self.policy["id"]]
        self.visible = visible_releases(self.releases, include_test)
        # A card of the other radio system hides the package, as the web page does.
        if self.app.store is not None and self.app.info and self.app.info["system"] != "unknown" and not compatible:
            self.border.grid_remove()
            self.checked.set(False)
            return
        self.border.grid()
        self.status.set(f"Installed: {installed[0] or 'unknown'}" if installed else "Not installed" if compatible else self.policy["system"])
        for widget in (self.hint_label, self.version_label, self.language_label, self.versions, self.languages, self.footer):
            widget.grid_remove()
        if not self.visible:
            self.hint.set(empty_hint(self.releases, include_test))
            self.hint_label.grid(row=1, column=0, columnspan=2, sticky="w", pady=(4, 0))
            self.checked.set(False)
            self.changed()
            return
        self.version_label.grid(row=1, column=0, sticky="w", pady=(6, 0))
        self.language_label.grid(row=1, column=1, sticky="w", pady=(6, 0), padx=(8, 0))
        self.versions.grid(row=2, column=0, sticky="ew")
        self.languages.grid(row=2, column=1, sticky="ew", padx=(8, 0))
        self.footer.grid(row=3, column=0, columnspan=2, sticky="ew", pady=(7, 0))
        self.groups = {}
        for release in self.visible:
            self.groups.setdefault(release["tag"], []).append(release)
        self.labels = {release_label(entries[0]): tag for tag, entries in self.groups.items()}
        self.versions["values"] = tuple(self.labels)
        preferred = preferred_release(self.visible, {"version": installed[0], "language": installed[1]} if installed else None,
                                      old["file"] if old else None)
        self.versions.set(release_label(preferred))
        self.checked.set(preselected(installed, self.checked.get() if self.touched else None))
        self.change_version(preferred["language"])

    def change_version(self, language=None):
        rows = self.groups.get(self.labels.get(self.versions.get()), [])
        languages = tuple(dict.fromkeys(r["language"] for r in rows))
        current = self.language_codes.get(self.languages.get(), self.languages.get())
        chosen = next((lang for lang in (language, current, "en", "all") if lang in languages), languages[0] if languages else "")
        self.language_codes = {("All" if lang == "all" else lang): lang for lang in languages}
        self.languages["values"] = tuple(self.language_codes)
        self.languages.set("All" if chosen == "all" else chosen)
        self.change_language()

    def change_language(self):
        release = self.selected()
        if release:
            size = f"{release['size'] / (1024 * 1024):.1f} MiB"
            self.metadata.set(size + ("" if release["channel"] == "release" else " | test version"))
        self.changed()

    def selected(self):
        tag = getattr(self, "labels", {}).get(self.versions.get())
        language = self.language_codes.get(self.languages.get(), self.languages.get())
        return next((r for r in self.visible if r["tag"] == tag and r["language"] == language), None)

    def enable(self, enabled, downloadable):
        self.check.configure(state="normal" if enabled and self.visible else "disabled")
        for field in (self.versions, self.languages):
            field.configure(state="readonly" if enabled else "disabled")
        self.download.configure(state="normal" if downloadable else "disabled")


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
        root.geometry("1060x860")
        root.minsize(900, 700)
        root.protocol("WM_DELETE_WINDOW", self.close)
        family = theme.apply(root)
        # Header bar: the same wordmark, subtitle and refresh action as the web page.
        header = ttk.Frame(root, style="Header.TFrame", padding=(22, 12))
        header.pack(fill="x")
        icon = catalogue_path().with_name("images") / "favicon-192.png"
        if icon.is_file():
            self.icon = tk.PhotoImage(file=str(icon))
            root.iconphoto(True, self.icon)
            self.mark = self.icon.subsample(6)
            ttk.Label(header, image=self.mark, style="Wordmark.TLabel").pack(side="left")
        else:
            ttk.Label(header, text="RF", style="Mark.TLabel").pack(side="left")
        ttk.Label(header, text="Rotorflight", style="Wordmark.TLabel").pack(side="left", padx=(9, 14))
        tk.Frame(header, background=theme.CHROME_BORDER, width=1, height=20).pack(side="left", padx=(0, 14))
        ttk.Label(header, text="Radio software updater", style="Subtitle.TLabel").pack(side="left")
        self.refresh_button = ttk.Button(header, text="Refresh catalogue", command=self.refresh, style="Chrome.TButton")
        self.refresh_button.pack(side="right")
        # The desktop app's extra: official branches built from source.
        self.development_button = ttk.Button(header, text="Master / Branches", command=self.open_development, style="Chrome.TButton")
        self.development_button.pack(side="right", padx=8)
        page = ttk.Frame(root, padding=(22, 16, 22, 8))
        page.pack(fill="both", expand=True)
        ttk.Label(page, text="Update your radio", style="Intro.TLabel").pack(anchor="w")
        ttk.Label(page, text="Choose your radio card, select the software and install verified packages.",
                  style="PageMuted.TLabel").pack(anchor="w", pady=(0, 12))
        layout = ttk.Frame(page)
        layout.pack(fill="x")
        layout.columnconfigure(0, weight=3, uniform="columns")
        layout.columnconfigure(1, weight=7, uniform="columns")
        # Radio card panel.
        card_outer, card = theme.panel(layout)
        card_outer.grid(row=0, column=0, sticky="nsew", padx=(0, 12))
        ttk.Label(card, text="Radio card", style="Title.TLabel").pack(anchor="w")
        theme.divider(card)
        state = ttk.Frame(card, style="Panel.TFrame")
        state.pack(fill="x", pady=(10, 4))
        self.card_dot = tk.Canvas(state, width=11, height=11, background=theme.SURFACE, highlightthickness=0)
        self.dot = self.card_dot.create_oval(1, 1, 10, 10, fill=theme.IDLE, outline="")
        self.card_dot.pack(side="left", padx=(0, 7))
        self.card_name = tk.StringVar(value="No card selected")
        ttk.Label(state, textvariable=self.card_name, style="Strong.TLabel", wraplength=230).pack(side="left")
        self.card_label = tk.StringVar(value="Connect your radio in USB storage mode or insert its SD card. Select the root folder when prompted.")
        ttk.Label(card, textvariable=self.card_label, style="Muted.TLabel", wraplength=250).pack(anchor="w", fill="x")
        self.choose = ttk.Button(card, text="Choose radio card", command=self.choose_card, style="Primary.TButton")
        self.choose.pack(fill="x", pady=(12, 0))
        self.recovery = ttk.Frame(card, style="Panel.TFrame")
        ttk.Label(self.recovery, text="Interrupted installation", style="Strong.TLabel").pack(anchor="w", pady=(12, 2))
        self.recovery_detail = tk.StringVar()
        ttk.Label(self.recovery, textvariable=self.recovery_detail, style="Muted.TLabel", wraplength=250).pack(anchor="w")
        self.resume_button = ttk.Button(self.recovery, text="Resume installation", command=lambda: self.resume(False), style="Primary.TButton")
        self.resume_button.pack(fill="x", pady=(8, 0))
        self.repair_button = ttk.Button(self.recovery, text="Resume using original ZIP", command=lambda: self.resume(True))
        self.repair_button.pack(fill="x", pady=(5, 0))
        self.cancel_button = ttk.Button(self.recovery, text="Cancel preparation", command=self.cancel)
        self.cancel_button.pack(fill="x", pady=(5, 0))
        # Software packages panel.
        packages_outer, packages = theme.panel(layout)
        packages_outer.grid(row=0, column=1, sticky="nsew")
        head = ttk.Frame(packages, style="Panel.TFrame")
        head.pack(fill="x")
        ttk.Label(head, text="Software packages", style="Title.TLabel").pack(side="left")
        self.source = tk.StringVar(value=catalog.source)
        ttk.Label(head, textvariable=self.source, style="Muted.TLabel").pack(side="right")
        theme.divider(packages)
        self.include_test = tk.BooleanVar(value=False)
        self.test_toggle = ttk.Checkbutton(packages, text="Include test versions (release candidates and snapshots)",
                                           variable=self.include_test, command=self.render)
        self.test_toggle.pack(anchor="w", pady=(8, 2))
        group = ttk.Frame(packages, style="Panel.TFrame")
        group.pack(fill="x")
        group.columnconfigure(0, weight=1)
        self.rows = []
        for i, policy in enumerate(catalog.policies.values()):
            self.rows.append(PackageRow(self, group, i, policy, self.availability))
        actions = ttk.Frame(packages, style="Panel.TFrame")
        actions.pack(fill="x", pady=(8, 0))
        self.install_button = ttk.Button(actions, text="Install selected packages", command=self.install, style="Primary.TButton")
        self.install_button.pack(side="right")
        # Install from a verified local ZIP, folded like the web page's details element.
        tk.Frame(packages, background=theme.LINE, height=1).pack(fill="x", pady=(12, 6))
        self.local_open = tk.BooleanVar(value=False)
        self.local_toggle = ttk.Button(packages, text="▸ Install from a verified local ZIP", style="Link.TButton",
                                       command=self.toggle_local)
        self.local_toggle.pack(anchor="w")
        self.local = ttk.Frame(packages, style="Panel.TFrame")
        ttk.Label(self.local, text="Use an original release ZIP and its expected SHA-256 checksum.", style="Muted.TLabel").pack(anchor="w")
        local_row = ttk.Frame(self.local, style="Panel.TFrame")
        local_row.pack(fill="x", pady=(6, 0))
        ttk.Label(local_row, text="Package", style="Panel.TLabel").pack(side="left", padx=(0, 6))
        self.local_package = ttk.Combobox(local_row, values=list(catalog.policies), state="readonly", width=20)
        self.local_package.set(next(iter(catalog.policies)))
        self.local_package.pack(side="left")
        self.local_button = ttk.Button(local_row, text="Install local ZIP", command=self.install_local, style="Primary.TButton")
        self.local_button.pack(side="right")
        # Installation status panel.
        status_outer, status = theme.panel(page, fill="both", expand=True, pady=(12, 0))
        ttk.Label(status, text="Installation status", style="Title.TLabel").pack(anchor="w")
        theme.divider(status)
        self.status = tk.StringVar(value="Ready.")
        ttk.Label(status, textvariable=self.status, style="Panel.TLabel", wraplength=960).pack(fill="x", pady=(6, 4))
        self.progress = ttk.Progressbar(status, mode="determinate")
        self.progress.pack(fill="x")
        ttk.Label(status, text="Activity log", style="Strong.TLabel").pack(anchor="w", pady=(10, 4))
        self.log = tk.Text(status, height=5, state="disabled", wrap="word", background=theme.SUNKEN, foreground=theme.TEXT,
                           relief="flat", highlightthickness=1, highlightbackground=theme.LINE, font=("Consolas", 9) if sys.platform == "win32" else ("Menlo", 10) if sys.platform == "darwin" else ("DejaVu Sans Mono", 9))
        # Packed from the bottom first, so a short window shrinks the log and never hides the button.
        ttk.Button(status, text="Save log", command=self.save_log).pack(side="bottom", anchor="w", pady=(6, 0))
        self.log.pack(fill="both", expand=True)
        ttk.Label(root, text="Rotorflight Updater " + version_label(), style="PageMuted.TLabel").pack(pady=(4, 8))
        self.render()
        root.after(100, self.poll)
        root.after(200, self.refresh)

    def toggle_local(self):
        self.local_open.set(not self.local_open.get())
        if self.local_open.get():
            self.local.pack(fill="x", pady=(4, 0))
            self.local_toggle.configure(text="▾ Install from a verified local ZIP")
        else:
            self.local.pack_forget()
            self.local_toggle.configure(text="▸ Install from a verified local ZIP")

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
            ready = self.info["system"] != "unknown"
            self.card_name.set(f"{self.store.root} | {self.info['system']}")
            details = [f"Radio: {self.info['board']}" if self.info["board"] else "",
                       f"Firmware: {self.info['firmware']}" if self.info["firmware"] else ""]
            for package, installed in self.info["packages"].items():
                details.append(f"{self.catalog.policies[package]['name']}: {installed[0] or 'Version unknown'}" +
                               (f" | {installed[1]}" if installed[1] else ""))
            self.card_label.set("\n".join(x for x in details if x) or "Card recognised. Select the packages to update.")
            self.card_dot.itemconfigure(self.dot, fill=theme.SUCCESS if ready else theme.WARNING)
        else:
            self.card_name.set("No card selected")
            self.card_label.set("Connect your radio in USB storage mode or insert its SD card. Select the root folder when prompted.")
            self.card_dot.itemconfigure(self.dot, fill=theme.IDLE)
        if self.pending:
            release = self.pending["release"]
            self.recovery_detail.set(f"{self.catalog.policies[release['packageId']]['name']} {release['version']} | {self.pending['phase']}" +
                                     (". Use the original release ZIP to finish staging." if self.pending["phase"] == "staging"
                                      else ". Keep the card connected while the updater recovers."))
            self.recovery.pack(fill="x")
        else:
            self.recovery.pack_forget()
        for row in self.rows:
            package = row.policy["id"]
            installed = self.info["packages"].get(package) if self.info else None
            row.load(self.catalog.releases, installed, self.compatible(package), self.include_test.get())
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
            release = row.selected()
            row.enable(enabled and not self.pending and (not self.store or self.compatible(row.policy["id"])),
                       enabled and release is not None and self.catalog.downloadable(release))
        def state(button, active):
            button.configure(state="normal" if active else "disabled")
        state(self.choose, enabled)
        state(self.refresh_button, enabled)
        state(self.development_button, enabled)
        state(self.test_toggle, enabled)
        state(self.install_button, ready and any(
            row.checked.get() and self.compatible(row.policy["id"]) and row.selected() and self.catalog.downloadable(row.selected()) for row in self.rows))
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

    def save_zip(self, row):
        release = row.selected()
        if not release:
            return
        path = filedialog.asksaveasfilename(initialfile=release["asset"], defaultextension=".zip",
                                            filetypes=[("ZIP archive", "*.zip")])
        if path:
            def save():
                data = self.catalog.download(release)
                Path(path).write_bytes(data)
                return path
            self.worker(save, lambda result: self.log_line(f"Saved verified ZIP: {result} | SHA-256 {release['sha256']}"))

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
    # Before Tk and the instance lock. A windowed Windows build has no console of its
    # own; it prints when its output is piped or redirected, as the CI does.
    if sys.argv[1:] == ["--version"]:
        print(version_label())
        raise SystemExit(0)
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
