"""The dashboard themes, right below their suite, one panel for each of the two: those the updater installed and those that
are chosen, each with a tick like a package. The others of the list are in a window, and in another what there is to know
about one (the web page's src/theme-panel.ts). The button that installs the packages installs the ticked themes
behind them (app.py). The list comes beside the catalogue and nothing waits for it."""
from datetime import datetime, timedelta, timezone
import threading
import tkinter as tk
from tkinter import messagebox, ttk

import i18n
from i18n import t
import theme as look
from core import Cancelled, channel, version_label
from diagnostics import debug
from themes import (ADDRESS, ThemeInstaller, ThemesChanged, download, installed_themes, load_index, needed_release, prepare_theme, suite_on_card, suite_release,
                    suite_uncertain, theme_news, theme_offer, theme_place, theme_question, theme_texts, theme_warnings)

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
        label.configure(wraplength=max(100, self.width - beside - EDGE), justify="left")
        self.found.append((label, beside))
        return label

    def resized(self, width):
        """By the width of the part, which the window gives it: a label's own width would follow its text."""
        if width == self.width:
            return
        self.width = width
        self.found = [(label, beside) for label, beside in self.found if label.winfo_exists()]
        for label, beside in self.found:
            label.configure(wraplength=max(100, width - beside - EDGE))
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
    """The whole of it opens something, by the pointer or by the keyboard, and shows when it has the focus."""
    def press(_event):
        row.focus_set()  # where the way back leads to
        work()
        return "break"

    def bind(widget):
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
    def __init__(self, app, parent, system):
        """`parent`: the grid of the packages."""
        self.app, self.system = app, system
        self.suite_row = next(row for row in app.rows if row.policy["id"] == system.package)
        self.place = 2 * app.rows.index(self.suite_row) + 1
        self.address = app.catalog.hosted_url.rstrip("/") + "/" if getattr(app.catalog, "hosted_url", None) else ADDRESS
        # Kept when the window is rebuilt in another language.
        before = getattr(app, "panels", {}).get(system.name)
        self.index = before.index if before else None
        self.pictures = before.pictures if before else {}  # (commit, theme, file): the PNG's bytes, None while it is loaded
        self.installed = None  # the themes on the card, None while they have not been read
        self.found = None  # the suite on the card, read with them: (version, language)
        self.unreadable = ""  # why they could not be read
        self.failure, self.loading = (before.failure, before.loading) if before else ("", False)
        self.controls, self.add = [], None  # what is off while an action runs; the button for further themes
        self.stops, self.wanted = {}, None  # what the keyboard can stand on, by what it is and its theme; where it goes next
        self.further = self.dialog = None  # the open windows: the further themes, and above them the details of a theme
        self.ticks = before.ticks if before else {}  # those the pilot set or took away, until another card is chosen
        self.drawn_for = None  # the suite the panel was drawn for, and why it can take no theme
        self.images = before.images if before else {}  # as they are shown, by picture and width; they stay: one that is freed in a thread is more than Tk bears
        self.waiting = before.waiting if before else {}  # by picture: what shows it once it is there
        self.loads = before.loads if before else threading.BoundedSemaphore(DOWNLOADS)
        self.panel = ttk.Frame(parent, style="Panel.TFrame")
        self.lines = Lines(self.panel, 560)

    @property
    def now(self):
        """This panel, or the one in its place when the window was built anew."""
        return self.app.panels[self.system.name]

    def on(self):
        """Where its suite is offered: on its system's tab, unless the card is one of the other system."""
        return bool(self.suite_row.border.winfo_manager())

    def silent(self):
        """Pilots do not know of these themes yet, there is none that a published suite can show, none for a development build
        that is on the card or ticked, and none on the card."""
        return not (self.system.announced or self.development() and any("texts" in theme_texts(self.index, theme, None) for theme in self.index["themes"]) or any(found["record"] for found in (self.installed or {}).values())
                    or self.index and any(suite["contract"] >= theme["contract"] and "texts" in theme["suites"].get(suite["tag"], ())
                                          for theme in self.index["themes"] for suite in self.index["suites"]))

    def say(self, line):
        """In the activity log, or in the debug log alone."""
        (debug if self.silent() else self.app.log_line)(line)

    def show(self):
        """After anything the panel depends on has changed: the tab, the card, the list."""
        if not self.on():
            self.close()
            self.panel.grid_remove()
            return
        if self.installed is None and not self.unreadable and self.card_ready() and not self.app.busy:
            self.read_card()
        self.draw()

    def enable(self, enabled):
        if self.on() and self.installed is not None and self.drawn_for != self.standing():  # another suite is ticked
            self.draw()
            return
        for control in self.controls + [button for dialog in (self.further, self.dialog) if dialog for button in dialog.buttons]:
            if control.winfo_exists():
                control.configure(state="normal" if enabled else "disabled")

    def forget(self, card=False):
        """The card is read again; `card`: another one was chosen."""
        self.installed, self.unreadable = None, ""
        if card:
            self.ticks.clear()
        self.close()

    def card_ready(self):
        return self.app.store is not None and self.app.info is not None and self.app.info["system"] == self.system.name and self.app.pending is None

    def read_card(self):
        """Whatever is in the folder ends nothing but this list: the packages do not depend on it."""
        self.found = self.app.info["packages"].get(self.system.package)
        try:
            self.found = suite_on_card(self.system, self.app.store, self.app.info)
            self.installed = installed_themes(self.system, self.app.store)
        except Exception as error:
            self.unreadable = t("themes.cardUnreadable", error=error)
            self.say(self.unreadable)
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

    def load(self):
        """Asked for with the catalogue; nothing waits for it, and without it a line stands in its place."""
        if self.loading:
            return
        self.index, self.failure, self.loading = None, "", True
        self.close()  # it shows what the old list says
        self.show()

        def done(index, error):
            panel = self.now
            panel.index, panel.loading, panel.failure = index, False, str(error) if error else ""
            panel.say(t("themes.failed", error=error) if error else t("themes.count", count=len(index["themes"])))
            panel.show()
            self.app.availability()  # an update is ticked
        self.in_background(lambda: load_index(self.system, self.address), done)

    def uncertain(self):
        return suite_uncertain(self.system, self.app.info)

    def development(self):
        """Whether the suite is one built from source: the ticked one, which is not on the card yet, else the one there."""
        planned = self.index is not None and self.card_ready() and self.app.planned_suite(self.suite_row)
        return planned[2] is None if planned else (self.suite() or {"tag": ""})["tag"] is None

    def suite(self):
        """The suite the themes are for: the one that is ticked, else the one on the card."""
        if not self.index or not self.card_ready() or self.installed is None:
            return None
        planned = self.app.planned_suite(self.suite_row)
        if planned:
            return next((dict(suite, language=planned[1]) for suite in self.index["suites"] if suite["tag"] == planned[2]), None)
        return suite_release(self.index, self.found, self.uncertain(), self.app.info["contracts"].get(self.system.package, 0))

    def reason(self):
        """Why no theme can be installed on this card, "" when one can."""
        if self.app.store is None or self.app.info is None:
            return t("themes.noCard")
        if self.app.pending is not None:
            return t("reason.pending")
        if self.app.info["system"] != self.system.name:
            return t("reason.unknownCard")
        if self.unreadable:
            return self.unreadable
        planned = self.app.planned_suite(self.suite_row)
        if not planned and not self.found:
            return t("themes.noSuite", suite=self.suite_row.policy["name"])
        if not planned and self.uncertain():
            return t("themes.uncertainSuite")
        found, version = self.suite(), (planned or self.found)[0] or t("packages.unknown")
        if planned and planned[2] is None:
            return t("themes.suiteFirst", version=version)
        return t("themes.otherSuite", version=version) if not found else "" if found["contract"] else t("themes.oldSuite", version=version)

    def standing(self):
        return self.suite(), self.reason() if self.index else ""  # which is not said without the list

    def themes(self):
        """What is shown of each theme: those of the list, then those on the card that the list no longer has."""
        listed, suite = self.index["themes"] if self.index else [], self.suite()
        installed = self.installed if self.installed is not None and self.card_ready() else {}

        def shown(theme, found):
            record = found["record"] if found else None
            return dict(id=(theme or record)["id"], name=(theme or record)["name"], theme=theme, record=record, offer=theme_offer(self.index, theme, suite, found))
        known = {theme["id"] for theme in listed}
        return [shown(theme, installed.get(theme["id"])) for theme in listed] + [
            shown(None, found) for name, found in installed.items() if found["record"] and name not in known]

    # ---- below the suite

    def text(self, text, style="Muted.TLabel"):
        self.lines.add(ttk.Label(self.panel, text=text, style=style)).pack(anchor="w", pady=(1, 0))

    def button(self, parent, text, work, style="TButton"):
        button = ttk.Button(parent, text=t(text), command=work, style=style)
        self.controls.append(button)
        return button

    def draw(self):
        if self.drawn_for != self.standing():
            self.close()  # what is open was offered for another suite
        focus = self.app.root.focus_lastfor()  # a widget that is not on the screen yet gets it only then
        at = next((stop for stop, widget in self.stops.items() if widget is focus or stop == self.wanted and not widget.winfo_ismapped()), None)
        self.stops, self.wanted = {}, None
        for widget in self.panel.winfo_children():
            widget.destroy()
        self.controls, self.add, self.drawn_for = [], None, self.standing()
        self.lines.clear()
        if self.silent():
            self.panel.grid_remove()
            return
        self.panel.grid(row=self.place, column=0, sticky="ew", padx=(18, 0), pady=(0, 6))
        ttk.Label(self.panel, text=t("themes.title"), style="Strong.TLabel").pack(anchor="w")
        if self.system.experimental or self.development():
            self.text(t("themes.experimental"), "Warning.TLabel")
        if self.index is None:
            self.text(t("themes.failed", error=self.failure) if self.failure else t("themes.loading"))
        # Without the list what is on the card can still be removed.
        below = [shown for shown in self.themes() if self.place_of(shown)["below"] and (self.index or shown["record"])]
        if self.index is not None:
            made = datetime.fromisoformat(self.index["generatedAt"].replace("Z", "+00:00"))
            if datetime.now(timezone.utc) - made > OLD_AFTER:
                date = made.astimezone().strftime("%d.%m.%Y" if i18n.current() == "de" else "%Y-%m-%d")
                self.text(t("themes.old", date=date), "Warning.TLabel")
            line = (self.reason() or ("" if below else t("themes.none"))) if self.index["themes"] else t("themes.empty")
            if line:
                self.text(line)
        for shown in sorted(below, key=lambda shown: shown["record"] is None):  # those on the card first
            self.row(shown)
        if self.index and self.index["themes"]:
            self.add = self.button(self.panel, "themes.add", self.add_themes)
            self.add.pack(anchor="w", pady=(6, 2))
            self.stops["add"] = self.add
        self.enable(not self.app.busy)
        # The keyboard goes on from where it was, or from the button where that is gone; an open window keeps it.
        if at and not (self.further or self.dialog):
            self.wanted = next((stop for stop in (at, "add") if stop in self.stops), None)
            if self.wanted:
                self.stops[self.wanted].focus_set()

    def add_themes(self):
        """The themes of the list that are not on the card, to choose from. What is ticked there stands below the suite."""
        if not self.app.busy:
            self.close()
            self.further = FurtherThemes(self)

    def place_of(self, shown):
        return theme_place(shown["offer"], self.ticks.get(shown["id"]))

    def variable(self, theme):
        """The tick of a theme, by its name in Tk alone: an object for it would go with the row and could be freed in a
        thread. The same in both places it can stand in, so that they never differ."""
        return f"theme-tick-{self.system.name}-{theme}"

    def row(self, shown, further=None):
        """The tick, what opens the details, and the button that removes the theme. `further`: the window of the further
        ones, when it stands there."""
        theme, offer = shown["theme"], shown["offer"]
        lines, controls = (further.lines, further.buttons) if further else (self.lines, self.controls)
        row = ttk.Frame(further.body if further else self.panel, style="Panel.TFrame")
        row.pack(fill="x")
        row.columnconfigure(1, weight=1)
        row.setvar(self.variable(shown["id"]), "1" if self.is_ticked(shown) else "0")
        tick = ttk.Checkbutton(row, variable=self.variable(shown["id"]), command=lambda: self.choose(shown, tick.instate(["selected"])))
        tick.grid(row=0, column=0, padx=(0, 4))
        if offer["action"]:
            controls.append(tick)
        else:
            tick.configure(state="disabled")
            if offer["state"] in ("current", "gone"):
                row.columnconfigure(0, minsize=tick.winfo_reqwidth() + 4)
                tick.grid_remove()
        # In the order of the keyboard.
        border = tk.Frame(row, background=look.SURFACE)
        border.grid(row=0, column=1, sticky="ew")
        frame = ttk.Frame(border, style="Panel.TFrame", padding=(2, 3))
        frame.pack(fill="x", padx=1, pady=1)
        side = ttk.Frame(row, style="Panel.TFrame")
        side.grid(row=0, column=2, sticky="e", padx=(10, 0))
        text, style = self.state(shown) if not further else ("", "")
        if text:
            ttk.Label(side, text=text, style=style).pack(side="left", padx=(0, 8))
        if offer["remove"]:
            remove = self.button(side, "themes.remove", lambda: self.remove(shown))
            remove.pack(side="left")
            self.stops["remove", shown["id"]] = remove
        beside = tick.winfo_reqwidth() + 28 + sum(part.winfo_reqwidth() + 8 for part in side.winfo_children())  # and the space around them
        if theme:
            self.picture(frame, theme, 0, 70).pack(side="left", padx=(0, 10))
            beside += 80
        words = ttk.Frame(frame, style="Panel.TFrame")
        words.pack(side="left", fill="x")
        lines.add(ttk.Label(words, text=shown["name"], style="Strong.TLabel"), beside).pack(anchor="w")
        said = " | ".join([self.version(shown), *([", ".join(theme["maintainers"])] if theme else [])])
        self.marked(words, lines, theme, said, "Muted.TLabel", beside).pack(anchor="w")
        notes = self.notes(shown)
        if notes:
            lines.add(ttk.Label(words, text=" | ".join(notes), style="Warning.TLabel"), beside).pack(anchor="w")
        opens(border, frame, lambda: self.details(shown))
        if not further:
            self.stops["tick", shown["id"]], self.stops["open", shown["id"]] = tick, border

    def is_ticked(self, shown):
        return self.place_of(shown)["ticked"]

    def choose(self, shown, on):
        self.ticks[shown["id"]] = on
        self.panel.setvar(self.variable(shown["id"]), "1" if on else "0")
        if not shown["record"]:  # its row below the suite comes or goes
            self.draw()
        self.app.availability()

    def state(self, shown):
        """What is said about a theme on the right of its row below the suite, and its style."""
        if shown["offer"]["state"] == "update":
            return t("themes.state.update"), "Update.TLabel"
        if not shown["record"] and self.is_ticked(shown):
            return t("themes.state.chosen"), "Update.TLabel"
        if not shown["record"] or shown["offer"]["state"] != "current" and (shown["offer"]["state"] != "gone" or self.index):
            return "", "Muted.TLabel"
        # Without a published RFSuite on the card nobody has looked for an update.
        return t("themes.state.current" if self.suite() else "themes.state.installed"), "Muted.TLabel"

    def marked(self, parent, lines, theme, text, style, beside):
        """A line of text, and behind it the mark of a theme that Rotorflight maintains."""
        frame = ttk.Frame(parent, style="Panel.TFrame")
        label = lines.add(ttk.Label(frame, text=text, style=style), beside)
        label.pack(side="left")
        if theme and theme["maintained"]:
            badge = self.badge(frame)
            width = 16 + 15 + sum(part.winfo_reqwidth() for part in badge.winfo_children())  # and the space around them

            def place():
                """Behind the text, or below it where that would leave the text too little room."""
                room = lines.width - beside - width - EDGE
                below = room < 150
                label.pack(side="top" if below else "left", anchor="w")
                badge.pack(side="top" if below else "left", anchor="w", padx=0 if below else 8)
                if not below:
                    label.configure(wraplength=room)
            place()
            lines.after.append(place)
        return frame

    def badge(self, parent):
        badge, icon = tk.Frame(parent, background=look.ACCENT_SOFT), getattr(self.app, "icon", None)
        if icon:
            self.mark = getattr(self, "mark", None) or icon.subsample(13)
            tk.Label(badge, image=self.mark, background=look.ACCENT_SOFT, borderwidth=0).pack(side="left", padx=(5, 0))
        tk.Label(badge, text="Rotorflight", background=look.ACCENT_SOFT, foreground=look.ACCENT_DARK, borderwidth=0,
                 font=(look.family(self.app.root), 8, "bold")).pack(side="left", padx=(4, 6), pady=1)
        return badge

    @staticmethod
    def version(shown):
        theme, record = shown["theme"], shown["record"]
        if not record or not theme:
            return (theme or record)["version"]
        if shown["offer"]["state"] == "update" and record["version"] != theme["version"]:
            return f"{record['version']} → {theme['version']}"
        return record["version"]

    # ---- the window: the details of a theme

    def details(self, shown):
        if not self.app.busy:
            if self.dialog:
                self.dialog.close()
            self.dialog = ThemeDialog(self, shown)

    def close(self):
        for dialog in (self.dialog, self.further):
            if dialog:
                dialog.close()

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
                if (key, width) not in self.images:
                    image = tk.PhotoImage(data=self.pictures[key], master=self.app.root)
                    # The nearest that Tk can do: twice the size, then every so-manieth pixel.
                    part = max(1, -(-2 * max(image.width(), image.height() * 5 // 3) // width))
                    self.images[key, width] = image.subsample(part // 2) if part % 2 == 0 else image.zoom(2).subsample(part)
                label.configure(image=self.images[key, width])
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
                    return download(self.system, index, theme, "screenshots", file, self.address)

            def done(data, error):
                if error:
                    del self.pictures[key]  # asked for again when it is shown again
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
        needed = needed_release(self.index, shown["theme"]["contract"]) if shown["theme"] else None
        values = dict(id=shown["id"], suite=(self.label(suite["tag"]) if suite["tag"] else suite["version"]) if suite else "", needed=self.label(needed) if needed else "")
        if offer["state"] == "unfinished":
            first.append(t("themes.note.unfinished") if offer["action"] else t("themes.state.unfinished"))
        if offer["state"] == "own":
            first.append(t("themes.note.own", **values))
        if not shown["theme"] and self.index:
            first.append(t("themes.note.gone"))
        # That the suite can show no theme at all is said once, above them.
        for key in offer["notes"]:
            if key != "contract" or suite["contract"]:
                note = t(f"themes.note.{'newerUnpublished' if key == 'newer' and not needed else key}", **values)
                # Of the update, not of the version on the card.
                first.append(t("themes.note.update", note=note) if offer["state"] == "update" and key in ("newer", "older") else note)
        return first

    # ---- the actions on the card

    def selected(self):
        """The ticked themes, each one that can be installed; none while another tab is open."""
        return [shown for shown in self.themes() if self.is_ticked(shown)] if self.on() else []

    def question(self, shown):
        """What is on the card for a theme as the pilot is asked, and what has to be said before a yes."""
        question = theme_question(self.system, self.app.store, shown["id"], shown["record"])
        return question, [t("themes.confirmOwn" if question[0] == "own" else "themes.confirmChanged", id=shown["id"], name=shown["name"])] if question and question[0] else []

    def prepare(self):
        return ThemeRun(self)

    def finished(self, message):
        self.app.status.set(message)
        self.app.log_line(message)

    def remove(self, shown):
        name, app = shown["name"], self.app
        parent = self.dialog.window if self.dialog else app.root
        try:
            question, warning = self.question(shown)
        except (OSError, ValueError) as error:
            messagebox.showerror(t("app.title"), str(error), parent=parent)
            app.inspect()  # what is shown may not hold any more
            return
        if not messagebox.askyesno(t("app.title"), "\n\n".join([*warning, t("themes.confirmRemove", name=name, card=app.store.root)]), parent=parent):
            return
        self.close()

        def gone(_result):
            self.ticks.pop(shown["id"], None)
            self.finished(t("themes.removed", name=name))
        app.worker(lambda: ThemeInstaller(self.system, app.catalog.policies, app.store, app.report).remove(shown["id"], question), gone, on_card=True)


class ThemeRun:
    """The installation of the ticked themes, for the list and the suite they were chosen for: a suite installed before
    them has to be that one. One that cannot be read or installed does not stop the others. `names`: those the pilot is
    asked about; `failed`: a sentence for each that is not installed; `left`: those a Cancel left out; `alone`: without a
    package before them; `begun`: the first is being written."""
    def __init__(self, panel):
        self.panel, self.app, self.index, self.suite = panel, panel.app, panel.index, panel.suite()
        self.names, self.warnings, self.failed, self.done, self.left = [], [], [], [], []
        self.asked, self.files, self.over = [], {}, set()
        self.alone = self.begun = False
        for shown in panel.selected():
            try:
                question, warning = panel.question(shown)
            except (OSError, ValueError) as error:
                self.fail(shown, error)
                continue
            self.asked.append((shown, question))
            if theme_warnings(shown["offer"]):
                note = panel.notes(dict(shown, offer=dict(shown["offer"], state="new", notes=theme_warnings(shown["offer"]))))[0]
                self.warnings.append(t("themes.confirmNote", name=shown["name"], note=note))
            self.warnings += warning
            self.names.append(self.name(shown))

    def name(self, shown):
        """As the pilot finds it again: RFSuite for Ethos lists a theme by its folder."""
        name = f"{shown['name']} {shown['theme']['version']}"
        return f"{name} ({shown['id']})" if self.panel.system.name == "Ethos" else name

    def fail(self, shown, error):
        changed = isinstance(error, ThemesChanged)
        self.over.add(shown["id"])
        if changed:
            self.app.events.put(("call", lambda: self.panel.now.load()))
        self.failed.append(t("themes.notInstalled", name=shown["name"], error=t("themes.changed") if changed else self.app.error_text(error)))

    def remaining(self):
        """Those that are neither installed nor have failed."""
        return [name for (shown, _question), name in zip(self.asked, self.names) if shown["id"] not in self.over]

    def fetch(self, stopped):
        """In a thread, before anything is written; `stopped` raises after a Cancel."""
        for shown, _question in self.asked:
            stopped()
            try:
                self.files[shown["id"]] = prepare_theme(self.panel.system, self.index, shown["theme"], self.suite, self.panel.address, self.app.report, stopped)
            except Cancelled:
                raise
            except Exception as error:
                self.fail(shown, error)

    def install(self, stop):
        """In a thread, behind the packages; a Cancel takes effect before the next is written."""
        for at, (shown, question) in enumerate(self.asked):
            if stop.is_set():
                self.left = self.remaining()
                return
            if shown["id"] not in self.files:
                continue
            self.begun = True
            try:
                ThemeInstaller(self.panel.system, self.app.catalog.policies, self.app.store, self.app.report).install(self.index, shown["theme"], self.suite, self.files[shown["id"]], question)
                self.done.append(self.names[at])
                self.over.add(shown["id"])
            except Exception as error:
                self.fail(shown, error)

    def finished(self):
        """In the window's own thread, behind an action that came to the themes; every other end is App.with_themes()."""
        panel, themes = self.panel.now, ", ".join(self.done)
        for shown, _question in self.asked:
            if self.name(shown) in self.done:
                panel.ticks.pop(shown["id"], None)
        if self.done:
            panel.finished(t("themes.installedEthos", list=themes) if panel.system.name == "Ethos" else t("themes.installed", list=themes))
        if self.left:
            panel.finished(t("themes.cancelled", list=", ".join(self.left)))
        if self.failed:
            self.app.open_log(True)
            panel.finished("\n\n".join(self.failed))
            messagebox.showerror(t("app.title"), "\n\n".join(self.failed))


class Dialog:
    """A window of the panel, with its title and `body` below it, which scrolls where it is higher than the window may be."""
    WIDTH, HEIGHT = 640, 620

    def __init__(self, themes, title, over):
        """`over`: the window it opens above."""
        self.themes, self.app, self.over = themes, themes.app, over
        self.buttons = []  # what is off while an action runs
        self.window = tk.Toplevel(over)
        self.window.withdraw()  # until it is filled and has its height
        self.window.configure(background=look.SURFACE)
        self.window.transient(over)
        self.window.minsize(self.WIDTH, 200)
        self.window.geometry(f"{self.WIDTH}x{self.highest()}+{over.winfo_rootx() + 60}+{over.winfo_rooty() + 40}")
        self.window.protocol("WM_DELETE_WINDOW", self.close)
        self.window.bind("<Escape>", lambda _event: self.close())
        self.window.title(title)
        self.page = page = ttk.Frame(self.window, style="Panel.TFrame", padding=(16, 10))
        page.pack(fill="both", expand=True)
        head = ttk.Frame(page, style="Panel.TFrame")
        head.pack(fill="x")
        close = ttk.Button(head, text=t("themes.close"), command=self.close)
        close.pack(side="right", padx=(10, 0))
        close.focus_set()
        name = ttk.Label(head, text=title, style="Title.TLabel")
        name.pack(side="left")
        look.divider(page)
        area, inner = look.scrollable(page)
        self.area = area
        inner.master.configure(background=look.SURFACE)
        area.pack(fill="both", expand=True)
        self.body = ttk.Frame(inner, style="Panel.TFrame")
        self.body.pack(fill="both", expand=True)
        self.lines = Lines(self.body, self.WIDTH - 32)
        self.lines.add(name, close.winfo_reqwidth() + 10)  # a long name in a wide font takes a second line

    def highest(self):
        return min(self.HEIGHT, self.window.winfo_screenheight() - 120)

    def show(self):
        """Once it is filled: no higher than what is in it."""
        self.window.update_idletasks()
        needed = self.page.winfo_reqheight() - self.area.winfo_reqheight() + self.body.winfo_reqheight()
        self.window.geometry(f"{self.WIDTH}x{min(self.highest(), needed)}")
        if self.over.winfo_viewable():
            self.window.deiconify()
        self.window.grab_set()  # not before: one that fails while it is filled would lock the app, unseen

    def close(self):
        self.window.destroy()


class FurtherThemes(Dialog):
    """The themes of the list that the updater has not installed on the card. A tick holds at once."""
    def __init__(self, themes):
        super().__init__(themes, t("themes.addTitle"), themes.app.root)
        shown = [one for one in themes.themes() if themes.place_of(one)["further"]]
        said = themes.reason() or t("themes.addHelp", button=t("packages.install")) if shown else t("themes.allOnCard")
        self.lines.add(ttk.Label(self.body, text=said, style="Muted.TLabel")).pack(anchor="w", pady=(4, 6))
        for one in shown:
            themes.row(one, self)
        self.show()

    def close(self):
        if self.themes.dialog:  # it would go with this window, unnoticed
            self.themes.dialog.close()
        self.themes.further = None
        super().close()
        if self.themes.add:
            self.themes.add.focus_set()


class ThemeDialog(Dialog):
    """The details of a theme."""
    def __init__(self, themes, shown):
        super().__init__(themes, shown["name"], themes.further.window if themes.further else themes.app.root)
        self.details(self.body, self.lines, shown)
        self.show()

    def close(self):
        self.themes.dialog = None
        super().close()
        if self.themes.further:
            self.themes.further.window.grab_set()  # which this window had taken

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

    def details(self, body, lines, shown):
        theme, offer = shown["theme"], shown["offer"]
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
            said = [(t("themes.publisher"), lambda table, beside: self.themes.marked(table, lines, theme, ", ".join(theme["maintainers"]), "Panel.TLabel", beside)), *said, *([(t("themes.tested"), ", ".join(map(self.themes.label, theme["tested"])))] if theme["tested"] else []),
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
        if offer["action"]:
            on = self.themes.is_ticked(shown)

            def choose():
                self.close()
                self.themes.choose(shown, not on)
            self.buttons.append(ttk.Button(actions, text=t("themes.unselect" if on else "themes.select"), command=choose,
                                           style="TButton" if on else "Primary.TButton"))
        if offer["remove"]:
            self.buttons.append(ttk.Button(actions, text=t("themes.remove"), command=lambda: self.themes.remove(shown)))
        for button in self.buttons:
            button.pack(side="left", padx=(0, 8))
