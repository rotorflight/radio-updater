"""The dashboard themes: below the packages those on the card, and in a window of their own all there are to choose
from (the web page's src/theme-panel.ts). It is a preview: nothing of it is in the window, and nothing is asked
for, until the pilot ticks it under "Experimental", a closed fold at the end of the page, there on the EdgeTX tab
only."""
from datetime import datetime, timedelta, timezone
import threading
import tkinter as tk
from tkinter import messagebox, ttk

import i18n
from i18n import t
import theme as look
from core import Cancelled, channel, version_label
from themes import ADDRESS, ThemeInstaller, ThemesChanged, download, installed_themes, load_index, prepare_theme, suite_on_card, suite_release, theme_news, theme_offer, theme_question

OLD_AFTER = timedelta(days=7)  # the page is built every day
PHASES = ("preflight", "inflight", "postflight")
DOWNLOADS = 4  # pictures at a time
EDGE = 4  # pixels a label is wider than its text


class Lines:
    """The lines of a part of the window, which break where it ends."""
    def __init__(self, frame, width):
        self.frame, self.width, self.found, self.after = frame, width, [], []
        frame.bind("<Configure>", lambda event: self.resized(event.width))

    def add(self, label, beside=0):
        """`beside`: what stands beside it in its row, in pixels."""
        label.configure(wraplength=max(150, self.width - beside - EDGE), justify="left")
        self.found.append((label, beside))
        return label

    def resized(self, width):
        """By the width of the part, which the window gives it: a label's own width would follow its text."""
        if width == self.width:
            return
        self.width = width
        self.found = [(label, beside) for label, beside in self.found if label.winfo_exists()]
        for label, beside in self.found:
            label.configure(wraplength=max(150, width - beside - EDGE))
        for work in self.after:
            work()

    def clear(self):
        self.found, self.after = [], []


def reveal(row):
    """Scrolls to a row that is not quite in sight."""
    area = row
    while not isinstance(area, tk.Canvas):
        if area.master is None:
            return
        area = area.master
    if not row.winfo_viewable():  # its page is covered by the details, and nothing on it has a place
        return
    top = row.winfo_rooty() - area.winfo_rooty()
    away = min(top, 0) or max(0, top + row.winfo_height() - area.winfo_height())
    if away:
        area.yview_moveto((area.canvasy(0) + away) / max(1, area.bbox("all")[3]))


def opens(row, frame, work):
    """The whole row opens something, by the pointer or by the keyboard, and shows when it has the focus."""
    def press(_event):
        row.focus_set()  # where the way back leads to
        work()
        return "break"

    def bind(widget):
        if isinstance(widget, ttk.Button):
            return
        widget.configure(cursor="hand2")
        widget.bind("<ButtonRelease-1>", press)
        for child in widget.winfo_children():
            bind(child)
    bind(frame)
    line = row["background"]
    row.configure(takefocus=1)
    for key in ("<Return>", "<space>"):
        row.bind(key, press)
    row.bind("<FocusIn>", lambda _event: (row.configure(background=look.ACCENT), reveal(row)))
    row.bind("<FocusOut>", lambda _event: row.configure(background=line))


class ThemePanel:
    def __init__(self, app, parent, below, end):
        """`below`: the widget the panel stands below; `end`: the page, at whose end the tick stands."""
        self.app, self.below = app, below
        self.address = app.catalog.hosted_url.rstrip("/") + "/" if getattr(app.catalog, "hosted_url", None) else ADDRESS
        # Kept when the window is rebuilt in another language.
        before = getattr(app, "themes", None)
        self.index = before.index if before else None
        self.pictures = before.pictures if before else {}  # (commit, theme, file): the PNG's bytes, None while it is loaded
        self.installed = None  # the themes on the card, None while they have not been read
        self.found = None  # the suite on the card, read with them: (version, language)
        self.unreadable = ""  # why they could not be read
        self.failure, self.loading = (before.failure, before.loading) if before else ("", False)
        self.wanted = before.wanted if before else False  # on, for the threads that load something
        self.buttons, self.dialog = [], None
        self.waiting = before.waiting if before else {}  # by picture: what shows it once it is there
        self.loads = before.loads if before else threading.BoundedSemaphore(DOWNLOADS)
        self.ticked = tk.BooleanVar(value=before.ticked.get() if before else i18n.setting("themes") is True)
        self.fold = ttk.Frame(end)
        self.fold_button = ttk.Button(self.fold, style="PageLink.TButton", command=lambda: self.unfold(not self.unfolded))
        self.fold_button.pack(anchor="w")
        self.toggle = ttk.Checkbutton(self.fold, text=t("themes.title"), variable=self.ticked, command=self.switched, style="Page.TCheckbutton")
        self.unfold(False)
        self.panel = ttk.Frame(parent, style="Panel.TFrame")
        self.lines = Lines(self.panel, 560)

    def offered(self):
        return self.app.system_tab.get() == "EdgeTX"

    def unfold(self, shown):
        self.unfolded = shown
        self.fold_button.configure(text=("▾ " if shown else "▸ ") + t("experimental.title"))
        if shown:
            self.toggle.pack(anchor="w", padx=(14, 0))
        else:
            self.toggle.pack_forget()

    def on(self):
        return self.offered() and self.ticked.get()

    def switched(self):
        i18n.store_setting("themes", self.ticked.get())
        self.forget()
        self.reload()
        self.show()

    def show(self):
        """After anything the panel depends on has changed: the switch, the tab, the card."""
        self.wanted = self.on()
        if self.offered():
            if not self.fold.winfo_manager():
                self.fold.pack(anchor="w", pady=(6, 0))
        else:
            self.fold.pack_forget()
        if not self.on():
            self.close()
            for widget in self.panel.winfo_children():
                widget.destroy()
            self.panel.pack_forget()
            return
        if self.index is None and not self.failure:
            self.load()
        if self.installed is None and not self.unreadable and self.edgetx() and not self.app.busy:
            self.read_card()
        self.draw()

    def enable(self, enabled):
        self.toggle.configure(state="normal" if enabled else "disabled")
        for button in self.buttons + (self.dialog.buttons if self.dialog else []):
            if button.winfo_exists():
                button.configure(state="normal" if enabled else "disabled")

    def forget(self):
        """Another card was chosen, or the card is read again."""
        self.installed, self.unreadable = None, ""
        self.close()

    def edgetx(self):
        return self.app.store is not None and self.app.info is not None and self.app.info["system"] == "EdgeTX" and self.app.pending is None

    def read_card(self):
        """A folder that cannot be read ends nothing but this list."""
        self.found = self.app.info["packages"].get("edgetx-suite")
        try:
            self.found = suite_on_card(self.app.store, self.found)
            self.installed = installed_themes(self.app.store)
        except (OSError, ValueError) as error:
            self.unreadable = t("themes.cardUnreadable", error=error)
            self.app.log_line(self.unreadable)
        for found in (self.installed or {}).values():
            if found["record"] and found["record"]["state"] != "installed":
                self.app.log_line(t("themes.incomplete", name=found["record"]["name"]))

    def in_background(self, work, done):
        """`done` gets what `work` returned, or its error, in the window's own thread."""
        def run():
            try:
                result, error = work(), None
            except Exception as caught:
                result, error = None, caught
            self.app.events.put(("call", lambda: done(result, error)))
        threading.Thread(target=run, daemon=True).start()

    def still(self):
        """Asked by a thread before each request."""
        if not self.app.themes.wanted:  # the panel may have been built anew
            raise Cancelled("Loading themes", False)

    def load(self):
        self.wanted = self.on()
        if self.loading:
            return
        self.close()  # it shows what the old list says
        self.failure, self.loading = "", True

        def done(index, error):
            panel = self.app.themes  # the window may have been built anew
            panel.index, panel.loading, panel.failure = index, False, ""
            if not panel.on():
                return
            if isinstance(error, Cancelled):  # switched off meanwhile, and on again
                panel.load()
            elif error:
                panel.failure = str(error)
                self.app.log_line(t("themes.failed", error=error))
            else:
                self.app.log_line(t("themes.count", count=len(index["themes"])))
            panel.draw()
        self.in_background(lambda: load_index(self.address, self.still), done)

    def uncertain(self):
        return "edgetx-suite" in self.app.info["uncertain"]

    def suite(self):
        return suite_release(self.index, self.found, self.uncertain()) if self.index and self.edgetx() and self.installed is not None else None

    def reason(self):
        """Why no theme can be installed on this card, "" when one can."""
        if self.app.store is None or self.app.info is None:
            return t("themes.noCard")
        if self.app.pending is not None:
            return t("reason.pending")
        if self.app.info["system"] != "EdgeTX":
            return t("reason.unknownCard")
        if self.unreadable:
            return self.unreadable
        if not self.found:
            return t("themes.noSuite")
        if self.uncertain():
            return t("themes.uncertainSuite")
        return "" if self.suite() else t("themes.otherSuite", version=self.found[0] or t("packages.unknown"))

    def themes(self):
        """What is shown of each theme: those of the list, then those on the card that the list no longer has."""
        listed, suite = self.index["themes"] if self.index else [], self.suite()
        installed = self.installed if self.installed is not None and self.edgetx() else {}

        def shown(theme, found):
            record = found["record"] if found else None
            return dict(id=(theme or record)["id"], name=(theme or record)["name"], theme=theme, record=record, offer=theme_offer(theme, suite, found))
        known = {theme["id"] for theme in listed}
        return [shown(theme, installed.get(theme["id"])) for theme in listed] + [
            shown(None, found) for name, found in installed.items() if found["record"] and name not in known]

    # ---- below the packages: the themes on the card

    def text(self, text, style="Muted.TLabel"):
        self.lines.add(ttk.Label(self.panel, text=text, style=style)).pack(anchor="w", pady=(1, 0))

    def button(self, parent, text, work, style="TButton"):
        button = ttk.Button(parent, text=t(text), command=work, style=style)
        self.buttons.append(button)
        return button

    def draw(self):
        for widget in self.panel.winfo_children():
            widget.destroy()
        self.buttons = []
        self.lines.clear()
        if not self.panel.winfo_manager():
            self.panel.pack(fill="x", pady=(10, 0), after=self.below)
        head = ttk.Frame(self.panel, style="Panel.TFrame")
        head.pack(fill="x")
        ttk.Label(head, text=t("themes.title"), style="Title.TLabel").pack(side="left")
        look.divider(self.panel)
        mine = [shown for shown in self.themes() if shown["record"]]
        updates = [shown for shown in mine if shown["offer"]["action"] == "update"]
        if mine:
            ttk.Label(head, text=t("themes.onCard", count=len(mine)), style="Muted.TLabel").pack(side="right")
        if self.index is None:
            self.text(t("themes.failed", error=self.failure) if self.failure else t("themes.loading"))
            if self.failure:
                for shown in mine:  # what is on the card can be removed without the list
                    self.row(shown)
                self.button(self.panel, "themes.retry", lambda: (self.load(), self.draw())).pack(anchor="w", pady=(4, 0))
            self.enable(not self.app.busy)
            return
        made = datetime.fromisoformat(self.index["generatedAt"].replace("Z", "+00:00"))
        if datetime.now(timezone.utc) - made > OLD_AFTER:
            date = made.astimezone().strftime("%d.%m.%Y" if i18n.current() == "de" else "%Y-%m-%d")
            self.text(t("themes.old", date=date), "Warning.TLabel")
        # Why none can be installed is of interest only where there is one.
        line = t("themes.empty") if not self.index["themes"] else self.reason() or (t("themes.none") if not mine else "")
        if line:
            self.text(line)
        for shown in updates + [one for one in mine if one not in updates]:
            self.row(shown)
        buttons = ttk.Frame(self.panel, style="Panel.TFrame")
        if self.index["themes"]:
            self.button(buttons, "themes.choose", self.choose).pack(side="left", padx=(0, 8))
        if len(updates) > 1:
            self.button(buttons, "themes.updateAll", lambda: self.install(updates), "Primary.TButton").pack(side="left")
        if buttons.winfo_children():
            buttons.pack(anchor="w", pady=(6, 0))
        self.enable(not self.app.busy)

    def row(self, shown):
        """One line: a press on it opens the details, where a theme can also be removed."""
        border = tk.Frame(self.panel, background=look.LINE)
        border.pack(fill="x", pady=2)
        frame = ttk.Frame(border, style="Row.TFrame", padding=(12, 4))
        frame.pack(fill="x", padx=1, pady=1)
        frame.columnconfigure(1, weight=1)
        name = ttk.Label(frame, text=shown["name"], style="Strong.TLabel")
        name.grid(row=0, column=0, sticky="w")
        version = ttk.Label(frame, text=self.version(shown), style="Muted.TLabel")
        if shown["offer"]["action"] == "update":
            side = self.button(frame, "themes.update", lambda: self.install([shown]), "Primary.TButton")
        else:
            text, style = self.state(shown, True)
            side = ttk.Label(frame, text=text, style=style)
        side.grid(row=0, column=2, rowspan=2, sticky="e", padx=(10, 0))

        def place():
            """Beside the name, or below it where that is too long for the window."""
            room = self.lines.width - 26 - side.winfo_reqwidth() - 10
            for line in (name, version):
                line.configure(wraplength=max(150, room - EDGE))
            beside = name.winfo_reqwidth() + 10 + version.winfo_reqwidth() <= room
            version.grid(row=0 if beside else 1, column=1 if beside else 0, columnspan=1 if beside else 2, sticky="w", padx=(10, 0) if beside else 0)
        place()
        self.lines.after.append(place)
        opens(border, frame, lambda: self.details(shown))

    def state(self, shown, below=False):
        """What is said about a theme on the right of its row, and its style. `below`: in the row below the packages."""
        offer = shown["offer"]
        if offer["state"] == "update":
            return t("themes.state.update"), "Update.TLabel"
        if offer["state"] == "unfinished":
            return t("themes.state.unfinished"), "Warning.TLabel"
        if offer["state"] == "gone":
            return (t("themes.note.gone"), "Warning.TLabel") if self.index else (t("themes.state.installed"), "Muted.TLabel")
        if "contract" in offer["notes"] or "texts" in offer["notes"]:
            return t("themes.state.incompatible"), "Warning.TLabel"
        if offer["state"] == "new":
            return "", "Muted.TLabel"
        if offer["state"] == "own":
            return t("themes.state.own"), "Muted.TLabel"
        # Without a published RFSuite on the card nobody has looked for an update.
        return t("themes.state.current") if below and self.suite() else t("themes.state.installed"), "Muted.TLabel"

    @staticmethod
    def version(shown):
        theme, record = shown["theme"], shown["record"]
        if not record or not theme:
            return (theme or record)["version"]
        if shown["offer"]["state"] == "update" and record["version"] != theme["version"]:
            return f"{record['version']} → {theme['version']}"
        return record["version"]

    # ---- the window: the list, and the details of a theme

    def choose(self):
        if not self.app.busy:
            self.dialog = ThemeDialog(self)
            self.dialog.list(self.themes())

    def details(self, shown):
        if not self.app.busy:
            self.dialog = ThemeDialog(self)
            self.dialog.details(shown)

    def close(self):
        if self.dialog:
            self.dialog.close()

    def picture(self, parent, theme, at, width):
        """Loaded when it is shown; one that cannot be loaded leaves its place empty."""
        file = theme["pictures"][at]
        # Black, and as high as the picture of a radio's screen, so nothing moves when it is there.
        place = tk.Frame(parent, background="#000000", width=width, height=width * 3 // 5)
        place.pack_propagate(False)
        label = tk.Label(place, background="#000000", borderwidth=0)
        label.pack(expand=True)
        key = (self.index["commit"], theme["id"], file["path"])

        def fill():
            if not label.winfo_exists():
                return
            try:
                image = tk.PhotoImage(data=self.pictures[key], master=label)
                # The nearest that Tk can do: twice the size, then every so-manieth pixel.
                part = max(1, -(-2 * max(image.width(), image.height() * 5 // 3) // width))
                image = image.subsample(part // 2) if part % 2 == 0 else image.zoom(2).subsample(part)
                label.configure(image=image)
                label.image = image
            except tk.TclError as error:
                self.app.log_line(f"{theme['id']}/{file['path']}: {error}")
        if self.pictures.get(key):
            fill()
            return place
        self.waiting.setdefault(key, []).append((label, fill))
        if key not in self.pictures:
            self.pictures[key] = None
            index = self.index

            def load():
                with self.loads:
                    self.still()
                    return download(index, theme, "screenshots", file, self.address, self.still)

            def done(data, error):
                shown = any(label.winfo_exists() for label, _fill in self.waiting[key])
                if isinstance(error, Cancelled) and shown and self.app.themes.on():  # switched off meanwhile, and on again
                    self.in_background(load, done)
                    return
                if error:
                    del self.pictures[key]  # asked for again when it is shown again
                    if self.app.themes is self and self.on():
                        self.app.log_line(f"{theme['id']}/{file['path']}: {error}")
                else:
                    self.pictures[key] = data
                waiting = self.waiting.pop(key)
                for _label, show in waiting if data else []:
                    show()
            self.in_background(load, done)
        return place

    @staticmethod
    def label(tag):
        return version_label({"version": tag.split("/", 1)[1], "channel": channel(tag) or "release"},
                             {"candidate": t("packages.candidate"), "snapshot": t("packages.snapshot")})

    def notes(self, shown):
        offer, suite, first = shown["offer"], self.suite(), []
        values = dict(id=shown["id"], suite=self.label(suite["tag"]) if suite else "")
        if offer["state"] == "unfinished":
            first.append(t("themes.note.unfinished") if offer["action"] else t("themes.state.unfinished"))
        if offer["state"] == "own":
            first.append(t("themes.note.own", **values))
        if not shown["theme"] and self.index:
            first.append(t("themes.note.gone"))
        return first + [t(f"themes.note.{key}", **values) for key in offer["notes"]]

    # ---- the actions on the card

    def agreed(self, chosen, text):
        """The question an action starts with, and what it was about for each theme; None when the pilot says no.
        After a yes the window closes: the progress, Cancel and the result are in the app's own."""
        parent = self.dialog.window if self.dialog else self.app.root
        try:
            questions = [theme_question(self.app.store, shown["id"], shown["record"]) for shown in chosen]
        except (OSError, ValueError) as error:
            messagebox.showerror(t("app.title"), str(error), parent=parent)
            self.forget()  # what is shown may not hold any more
            self.show()
            return None
        warnings = [t("themes.confirmOwn" if question[0] == "own" else "themes.confirmChanged", id=shown["id"], name=shown["name"])
                    for shown, question in zip(chosen, questions) if question and question[0]]
        if not messagebox.askyesno(t("app.title"), "\n\n".join(warnings + [text]), parent=parent):
            return None
        self.close()
        return questions

    def finished(self, message):
        self.app.status.set(message)
        self.app.log_line(message)

    def install(self, chosen):
        """Several are asked about once and downloaded before the first is written. They are written one after the
        other; a failure ends that, and those already written stay."""
        suite, first, count, card = self.suite(), chosen[0]["theme"], len(chosen), self.app.store.root
        questions = self.agreed(chosen, t("themes.confirmAll", count=count, card=card, list="\n".join(f"{shown['name']} {self.version(shown)}" for shown in chosen))
                                if count > 1 else t("themes.confirmInstall", name=first["name"], version=first["version"], card=card))
        if questions is None:
            return
        index, app = self.index, self.app
        stop = threading.Event()

        def stopped():
            if stop.is_set():
                raise Cancelled("Downloading theme", False)

        def work():
            try:
                files = [prepare_theme(index, shown["theme"], suite, self.address, app.report, stopped) for shown in chosen]
            except ThemesChanged:
                app.events.put(("call", self.reload))
                raise ValueError(t("themes.changed")) from None
            decided = threading.Event()
            app.events.put(("call", lambda: self.commit(stop, decided)))
            decided.wait()
            stopped()
            for shown, prepared, question in zip(chosen, files, questions):
                if count > 1:
                    app.events.put(("log", f"{shown['name']} {shown['theme']['version']}"))
                ThemeInstaller(app.catalog.policies, app.store, app.report).install(index, shown["theme"], suite, prepared, question)
        app.worker(work, lambda _result: self.finished(t("themes.updated", count=count) if count > 1 else
                                                       t("themes.installed", name=first["name"], version=first["version"])), stop=stop)

    def reload(self):
        """The list is asked for again, if the themes are switched on."""
        self.index, self.failure = None, ""
        if self.unreadable:  # and the card
            self.forget()
            self.show()
        if self.on():
            self.load()
            self.draw()

    def commit(self, stop, decided):
        """In the window's own thread, where Cancel is pressed: either that came before, or from here on there is none."""
        if not stop.is_set():
            self.app.stop = None
        decided.set()
        self.app.availability()

    def remove(self, shown):
        name, app = shown["name"], self.app
        questions = self.agreed([shown], t("themes.confirmRemove", name=name, card=app.store.root))
        if questions is None:
            return
        app.worker(lambda: ThemeInstaller(app.catalog.policies, app.store, app.report).remove(shown["id"], questions[0]),
                   lambda _result: self.finished(t("themes.removed", name=name)), on_card=True)


class ThemeDialog:
    """The list of all themes, and in its place the details of one; the list stays as it was, for the way back."""
    WIDTH = 640

    def __init__(self, themes):
        self.themes, self.app = themes, themes.app
        self.buttons = []  # the actions on the card, off while one runs
        self.window = tk.Toplevel(self.app.root)
        self.window.configure(background=look.SURFACE)
        self.window.transient(self.app.root)
        self.window.minsize(self.WIDTH, 420)
        icon = getattr(self.app, "icon", None)
        self.mark = icon.subsample(13) if icon else None
        self.window.geometry(f"{self.WIDTH}x{min(620, self.window.winfo_screenheight() - 120)}+{self.app.root.winfo_rootx() + 60}+{self.app.root.winfo_rooty() + 40}")
        self.window.protocol("WM_DELETE_WINDOW", self.close)
        self.window.bind("<Escape>", lambda _event: self.back())
        self.pages = []  # the open ones: (frame, title, what gets the focus when it is shown again)
        self.window.grab_set()

    def page(self, title):
        """A page over what is there: its head, and a part that scrolls."""
        back = bool(self.pages)
        if back:
            before, name, _focus = self.pages[-1]
            self.pages[-1] = before, name, self.window.focus_get()
            before.pack_forget()
        page = ttk.Frame(self.window, style="Panel.TFrame", padding=(16, 10))
        page.pack(fill="both", expand=True)
        self.window.title(title)
        head = ttk.Frame(page, style="Panel.TFrame")
        head.pack(fill="x")
        first = close = ttk.Button(head, text=t("themes.close"), command=self.close)
        close.pack(side="right", padx=(10, 0))
        beside = close.winfo_reqwidth() + 10
        if back:
            first = ttk.Button(head, text="‹ " + t("themes.back"), command=self.back)
            first.pack(side="left", padx=(0, 10))
            beside += first.winfo_reqwidth() + 10
        name = ttk.Label(head, text=title, style="Title.TLabel")
        name.pack(side="left")
        look.divider(page)
        area, inner = look.scrollable(page)
        inner.master.configure(background=look.SURFACE)
        area.pack(fill="both", expand=True)
        body = ttk.Frame(inner, style="Panel.TFrame")
        body.pack(fill="both", expand=True)
        self.pages.append((page, title, None))
        first.focus_set()
        lines = Lines(body, self.WIDTH - 32)
        lines.add(name, beside)  # a long name in a wide font takes a second line
        return body, lines

    def back(self):
        if len(self.pages) < 2:
            self.close()
            return
        self.pages.pop()[0].destroy()
        page, title, focus = self.pages[-1]
        page.pack(fill="both", expand=True)
        self.window.title(title)
        if focus:
            focus.focus_set()

    def close(self):
        self.themes.dialog = None
        self.window.destroy()

    def badge(self, parent):
        """The mark of the themes that Rotorflight maintains."""
        badge = tk.Frame(parent, background=look.ACCENT_SOFT)
        if self.mark:
            tk.Label(badge, image=self.mark, background=look.ACCENT_SOFT, borderwidth=0).pack(side="left", padx=(5, 0))
        tk.Label(badge, text="Rotorflight", background=look.ACCENT_SOFT, foreground=look.ACCENT_DARK, borderwidth=0,
                 font=(look.family(self.app.root), 8, "bold")).pack(side="left", padx=(4, 6), pady=1)
        return badge

    def publisher(self, parent, lines, theme, style, beside):
        frame = ttk.Frame(parent, style="Panel.TFrame")
        badge = self.badge(frame) if theme["maintained"] else None
        if badge:
            beside += 16 + 15 + sum(part.winfo_reqwidth() for part in badge.winfo_children())  # and the space around them
        lines.add(ttk.Label(frame, text=", ".join(theme["maintainers"]), style=style), beside).pack(side="left")
        if badge:
            badge.pack(side="left", padx=8)
        return frame

    def list(self, themes):
        body, lines = self.page(t("themes.choose"))
        for shown in themes:
            theme = shown["theme"]
            if not theme:
                continue
            border = tk.Frame(body, background=look.SURFACE)
            border.pack(fill="x")
            frame = ttk.Frame(border, style="Row.TFrame", padding=(2, 4))
            frame.pack(fill="x", padx=1, pady=1)
            frame.columnconfigure(1, weight=1)
            self.themes.picture(frame, theme, 0, 80).grid(row=0, column=0, rowspan=2, padx=(0, 12))
            text, style = self.themes.state(shown)
            state = ttk.Label(frame, text=text, style=style)
            beside = 80 + 12 + 40 + (state.winfo_reqwidth() + 16 if text else 0)
            lines.add(ttk.Label(frame, text=shown["name"], style="Strong.TLabel"), beside).grid(row=0, column=1, sticky="sw")
            self.publisher(frame, lines, theme, "Muted.TLabel", beside).grid(row=1, column=1, sticky="nw")
            if text:
                state.grid(row=0, column=2, rowspan=2, padx=8)
            ttk.Label(frame, text="›", style="Muted.TLabel").grid(row=0, column=3, rowspan=2, padx=(4, 10))
            tk.Frame(body, background=look.LINE, height=1).pack(fill="x")
            opens(border, frame, lambda shown=shown: self.details(shown))

    def pairs(self, body, lines, said):
        """Names with what is said about each beside them, in one table. `said`: (name, text), or in place of the text
        what makes the widget, from the table and the width of the names."""
        table = ttk.Frame(body, style="Panel.TFrame")
        table.pack(anchor="w", pady=(8, 6))
        names = [ttk.Label(table, text=name, style="Muted.TLabel") for name, _ in said]
        beside = max(name.winfo_reqwidth() for name in names) + 16
        for row, (name, (_, value)) in enumerate(zip(names, said)):
            name.grid(row=row, column=0, sticky="nw", padx=(0, 16), pady=2)
            widget = value(table, beside) if callable(value) else lines.add(ttk.Label(table, text=value, style="Panel.TLabel"), beside)
            widget.grid(row=row, column=1, sticky="w")

    def details(self, shown):
        theme, offer = shown["theme"], shown["offer"]
        body, lines = self.page(shown["name"])
        if theme:
            lines.add(ttk.Label(body, text=theme["description"], style="Panel.TLabel")).pack(anchor="w", pady=(4, 8))
            pictures = ttk.Frame(body, style="Panel.TFrame")
            pictures.pack(anchor="w")
            for at, phase in enumerate(PHASES):
                one = ttk.Frame(pictures, style="Panel.TFrame")
                one.pack(side="left", padx=(0, 8))
                self.themes.picture(one, theme, at, 192).pack()
                ttk.Label(one, text=t(f"themes.phase.{phase}"), style="Muted.TLabel").pack()
            if theme.get("about"):
                lines.add(ttk.Label(body, text=theme["about"], style="Panel.TLabel")).pack(anchor="w", pady=(8, 0))
            since, changes = theme_news(theme, offer, shown["record"])
            if changes:
                head = t("themes.newSince", version=since) if since else t("themes.new")
                lines.add(ttk.Label(body, text=head, style="Strong.TLabel")).pack(anchor="w", pady=(10, 0))
                self.pairs(body, lines, [(change["version"], change["text"]) for change in changes])
        said = [(t("themes.version"), self.themes.version(shown))]
        if theme:
            said = [(t("themes.publisher"), lambda table, beside: self.publisher(table, lines, theme, "Panel.TLabel", beside)), *said, (t("themes.tested"), ", ".join(map(self.themes.label, theme["tested"]))),
                    (t("themes.screens"), ", ".join(theme["resolutions"])), (t("themes.size"), f"{-(-theme['size'] // 1024)} KB")]
        self.pairs(body, lines, said)
        notes = self.themes.notes(shown)
        if notes:
            lines.add(ttk.Label(body, text="   |   ".join(notes), style="Warning.TLabel")).pack(anchor="w", pady=1)
        reason = "" if offer["action"] or not self.themes.index else self.themes.reason()
        if reason:
            lines.add(ttk.Label(body, text=reason, style="Muted.TLabel")).pack(anchor="w", pady=1)
        actions = ttk.Frame(body, style="Panel.TFrame")
        actions.pack(anchor="w", pady=(8, 0))
        self.buttons = []
        if offer["action"]:
            self.buttons.append(ttk.Button(actions, text=t("themes.update") if offer["action"] == "update" else t("themes.install"),
                                           command=lambda: self.themes.install([shown]), style="Primary.TButton"))
        if offer["remove"]:
            self.buttons.append(ttk.Button(actions, text=t("themes.remove"), command=lambda: self.themes.remove(shown)))
        for button in self.buttons:
            button.pack(side="left", padx=(0, 8))
