"""Native branch selection and explicit source-build confirmation."""
from pathlib import Path
from i18n import t
import tkinter as tk
from tkinter import filedialog, messagebox, ttk

from core import MAX_ARCHIVE, Cancelled, sha
import i18n
from development import discover_languages, discover_sources, download_and_build


def confirm_translation_warnings(release, parent):
    warning = release.get("sourceBuild", {}).get("translationWarnings")
    if not warning:
        return True
    examples = ", ".join(warning["examples"][:4])
    message = t("development.translationWarning", keys=warning["keys"], occurrences=warning["occurrences"], examples=examples)
    return messagebox.askyesno(t("development.warning"), message, parent=parent)

def development_cache():
    """Where the app keeps the ZIP of a development build while it is being installed, so an
    interrupted installation can be finished without building it again; next to the settings."""
    return i18n.settings_path().parent / "development-builds"


def keep_development_zip(release, data):
    if release.get("sourceBuild"):
        folder = development_cache()
        folder.mkdir(parents=True, exist_ok=True)
        (folder / (release["sha256"] + ".zip")).write_bytes(data)


def drop_development_zip(release):
    if release.get("sourceBuild"):
        (development_cache() / (release["sha256"] + ".zip")).unlink(missing_ok=True)


def cached_development_zip(release):
    """The kept ZIP of a development build, only if its SHA-256 is the one in the journal."""
    path = development_cache() / (release["sha256"] + ".zip")
    try:
        with open(path, "rb") as handle:
            data = handle.read(MAX_ARCHIVE + 1)
    except OSError:
        return None
    return data if sha(data) == release["sha256"] and len(data) == release["size"] else None


def install_kept(installer, release, data):
    """Install, keeping a development build's ZIP until the installation is complete."""
    keep_development_zip(release, data)
    try:
        installer.install(release, data)
    except Cancelled as stopped:
        if not stopped.written:  # nothing on the card needs the ZIP
            drop_development_zip(release)
        raise
    drop_development_zip(release)



class DevelopmentDialog:
    def __init__(self, app):
        self.app = app
        self.window = tk.Toplevel(app.root)
        self.window.title(t("development.title"))
        self.window.transient(app.root)
        self.window.protocol("WM_DELETE_WINDOW", self.close)
        self.window.minsize(630, 290)
        self.branches = {}
        self.current_branch = None
        self.languages = []
        self.closed = False
        frame = ttk.Frame(self.window, padding=16)
        frame.pack(fill="both", expand=True)
        frame.columnconfigure(1, weight=1)
        ttk.Label(frame, text=t("development.heading"),
                  font=("TkDefaultFont", 13, "bold")).grid(row=0, column=0, columnspan=3, sticky="w")
        ttk.Label(frame, text=t("development.text"),
                  wraplength=590).grid(row=1, column=0, columnspan=3, sticky="w", pady=(3, 10))
        self.packages = {policy["name"]: key for key, policy in app.catalog.policies.items()}
        self.package = ttk.Combobox(frame, values=list(self.packages), state="readonly")
        compatible = next((name for name, key in self.packages.items() if app.compatible(key)), None)
        self.package.set(compatible or next(iter(self.packages)))
        self.package.bind("<<ComboboxSelected>>", lambda _event: self.load_branches())
        self.branch = ttk.Combobox(frame, state="readonly")
        self.branch.bind("<<ComboboxSelected>>", lambda _event: self.choose_branch())
        self.language = ttk.Combobox(frame, state="readonly")
        for r, (label, field) in enumerate(((t("development.package"), self.package), (t("development.branch"), self.branch),
                                           (t("development.language"), self.language)), 2):
            ttk.Label(frame, text=label).grid(row=r, column=0, sticky="w", padx=(0, 8), pady=4)
            field.grid(row=r, column=1, sticky="ew", pady=4)
        self.refresh = ttk.Button(frame, text=t("development.refresh"), command=self.load_branches)
        self.refresh.grid(row=3, column=2, padx=(8, 0), pady=4)
        self.commit = tk.StringVar(value=t("development.selectBranch"))
        ttk.Label(frame, textvariable=self.commit, wraplength=590).grid(row=5, column=0, columnspan=3, sticky="w", pady=(7, 0))
        ttk.Label(frame, textvariable=app.status, wraplength=590).grid(row=6, column=0, columnspan=3, sticky="w", pady=(6, 8))
        actions = ttk.Frame(frame)
        actions.grid(row=7, column=0, columnspan=3, sticky="ew")
        self.export = ttk.Button(actions, text=t("development.save"), command=lambda: self.build(False))
        self.export.pack(side="left")
        self.install = ttk.Button(actions, text=t("development.install"), command=lambda: self.build(True))
        self.install.pack(side="right")
        # This window holds the input, so it has its own Cancel while a build is installed (not while
        # it is downloaded and built, which have none).
        self.stop_button = ttk.Button(actions, text=t("action.cancel"), command=app.stop_action)
        self.window.grab_set()
        self.window.after(100, self.load_branches)
        self.window.after(150, self.availability)

    def close(self):
        if self.app.busy:
            messagebox.showinfo("Development builds", "Wait for the current operation to finish.", parent=self.window)
            return
        self.closed = True
        self.window.destroy()

    def availability(self):
        if self.closed:
            return
        enabled = not self.app.busy
        ready = enabled and self.current_branch is not None and self.language.get() in self.languages
        self.package.configure(state="readonly" if enabled else "disabled")
        self.branch.configure(state="readonly" if enabled and self.branches else "disabled")
        self.language.configure(state="readonly" if enabled and self.languages else "disabled")
        self.refresh.configure(state="normal" if enabled else "disabled")
        self.export.configure(state="normal" if ready else "disabled")
        compatible = self.app.store is not None and not self.app.pending and self.app.compatible(self.packages[self.package.get()])
        self.install.configure(state="normal" if ready and compatible else "disabled")
        stoppable = self.app.busy and self.app.stop is not None
        if stoppable and not self.stop_button.winfo_manager():
            self.stop_button.pack(side="right", padx=(0, 8))
        elif not stoppable and self.stop_button.winfo_manager():
            self.stop_button.pack_forget()
        self.stop_button.configure(state="disabled" if stoppable and self.app.stop.is_set() else "normal")
        self.window.after(150, self.availability)

    def load_branches(self):
        if self.closed:
            return
        if self.app.busy:
            # Start-up work still runs; try again instead of leaving the list empty.
            self.window.after(300, self.load_branches)
            return
        self.set_selectors("disabled")
        key = self.packages[self.package.get()]
        self.branches, self.languages = {}, []
        self.branch.set("")
        self.language.set("")
        self.current_branch = None
        self.commit.set(t("development.loading"))

        def loaded(rows):
            if self.closed:
                return
            def title(row):
                if row.kind == "branch":
                    return row.name + (" " + t("development.defaultBranch") if row.default else "")
                return row.label + (" \u2014 " + t("development.unreviewed") if row.fork else "")
            self.branches = {title(row): row for row in rows}
            self.branch["values"] = list(self.branches)
            self.branch.set(next(iter(self.branches)))
            self.choose_branch()

        self.app.worker(lambda: discover_sources(key), loaded)

    def set_selectors(self, state):
        for field in (self.package, self.branch, self.language):
            field.configure(state=state)

    def choose_branch(self):
        if self.closed or self.app.busy or self.branch.get() not in self.branches:
            return
        self.set_selectors("disabled")
        key = self.packages[self.package.get()]
        selected = self.branches[self.branch.get()]
        self.current_branch = selected
        self.commit.set(t("development.commit", commit=selected.commit))
        self.languages = []
        self.language.set("")

        def loaded(languages):
            if self.closed:
                return
            self.languages = languages
            self.language["values"] = languages
            self.language.set("en" if "en" in languages else languages[0])
            self.app.status.set(t("development.ready"))

        self.app.worker(lambda: discover_languages(key, selected), loaded)

    def build(self, install):
        key = self.packages[self.package.get()]
        branch, language = self.current_branch, self.language.get()
        if self.app.busy or branch is None or language not in self.languages:
            return
        if install and (self.app.store is None or self.app.pending or not self.app.compatible(key)):
            return
        details = t("development.details", package=self.package.get(), branch=branch.label or branch.name, language=language, commit=branch.commit)
        if branch.kind == "pull":
            details += "\n\n" + t("development.pullWarning")
        path = None
        if install:
            details = self.app.with_edgetx_warning(details + "\n\n" + t("development.installOn", card=self.app.store.root), [key])
        else:
            details += "\n\n" + t("development.export")
        if not messagebox.askyesno(t("development.confirm"), details, parent=self.window):
            return
        if not install:
            path = filedialog.asksaveasfilename(parent=self.window, defaultextension=".zip",
                initialfile=f"{key}-development-{branch.commit[:12]}-{language}.zip",
                filetypes=[("ZIP archive", "*.zip")])
            if not path:
                return
        installer = self.app.installer() if install else None

        def finished(release):
            source = release["sourceBuild"]
            self.app.log_line(f"Development build {source['branch']} {source['commit']} | source-derived ZIP SHA-256 {release['sha256']}")
            self.app.status.set(t("development.complete") if install else f"Saved verified development ZIP: {path}")
            self.close()

        def prepared(result):
            release, data = result
            if not confirm_translation_warnings(release, self.window):
                self.app.status.set(t("development.cancelled"))
                return

            def apply():
                if install:
                    install_kept(installer, release, data)
                else:
                    Path(path).write_bytes(data)
                return release

            self.app.worker(apply, finished, stop=installer.stop if installer else None)

        self.app.worker(lambda: download_and_build(self.app.catalog.policies, key, branch, language, self.app.report),
                        prepared)
