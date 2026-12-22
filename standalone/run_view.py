"""Draws the steps of the running action (steps.py) below the tabs. It only shows what the run reports:
an error in here ends the drawing, never the installation, and the plain status line with its bar takes
over. The web page's run-view.ts is the same."""
import time
from tkinter import ttk

from diagnostics import debug
from i18n import t
from steps import KEEP, Run, duration, end_state, grouped

MARKS = {"open": "○", "running": "▶", "done": "✓", "failed": "✗", "stopped": "■"}
NAME_STYLES = {"open": "Muted.TLabel", "running": "Strong.TLabel", "done": "Muted.TLabel", "failed": "Strong.TLabel", "stopped": "Strong.TLabel"}


def _safely(method):
    def call(self, *args, **values):
        try:
            return method(self, *args, **values)
        except Exception as error:
            debug(f"The step display failed: {error!r}")
            self.clear()
    return call


class RunView:
    def __init__(self, on_shown, short):
        self.short = short  # whether the window is too short for every step beside what came out of them
        self.on_shown = on_shown  # (steps shown, run over): the window hides or shows its plain status line
        self.run = None
        self.box = self.head = None

    def attach(self, head, box):
        """head: the place of the title and the time; box: that of the steps. Again after the window was
        rebuilt in another language."""
        self.head, self.box = head, box
        self.title = ttk.Label(head, style="Strong.TLabel")
        self.title.pack(side="left")
        self.time = ttk.Label(head, style="Muted.TLabel")
        self.time.pack(side="right", padx=(12, 0))
        self.rows = ttk.Frame(box, style="Panel.TFrame")
        self.rows.pack(fill="x")
        self.rows.columnconfigure(2, weight=1)
        self.state = ttk.Label(box, style="Panel.TLabel", wraplength=980, justify="left")
        self.outcome = ttk.Label(box, style="Panel.TLabel", wraplength=980, justify="left")
        box.bind("<Configure>", lambda event: [label.configure(wraplength=max(300, event.width - 4)) for label in (self.state, self.outcome)])
        self.shape, self.second, self.widgets = None, -1, []
        self.redraw()

    @_safely
    def redraw(self):
        if self.run:
            self.draw()

    @property
    def over(self):
        return self.run is not None and self.ended_at is not None

    @_safely
    def begin(self, name, version, way, installed=False, journal=None, source=None, index=1, count=1):
        """A package of the action starts; the time runs on from the first."""
        if self.run is None:
            self.started_at, self.ended_at, self.lines, self.stopping = time.monotonic(), None, [], False
        self.about = {"name": name, "version": version}
        self.index, self.count = index, count
        self.began = way in ("resume", "discard")  # whether this package's run had written to the card
        self.run = Run(way, installed, journal, source)
        self.draw()

    @_safely
    def enter(self, step):
        if self.run and not self.over:
            self.run.enter(step)
            self.dirty = True

    @_safely
    def progress(self, phase, done, total, journal=KEEP):
        if self.run and not self.over:
            self.run.observe(phase, done, total, journal)
            self.began = self.began or bool(self.run.journal)
            self.dirty = True

    @_safely
    def summary(self, total, counts):
        if self.run:
            self.lines.append(("end.installed", {**self.about, **counts}) if counts else ("end.checked", {**self.about, "total": total}))
            self.dirty = True

    @_safely
    def cancelling(self):
        if self.run and not self.over and self.run.way != "discard":  # a discard runs to its end
            self.stopping = True
            self.draw()

    @_safely
    def done(self):
        if self.run and not self.over:
            self.run.finish()
            if self.lines:
                self.lines.append(("end.next", {}))
            self._stop()

    @_safely
    def end(self, state):
        """It "failed" or was "stopped"; what that means for the card follows once the card was read."""
        if self.run and not self.over:
            self.run.end(state)
            self._stop()

    @_safely
    def card_read(self, pending):
        """pending: the journal's phase as read from the card again, None for none, or steps.UNREADABLE."""
        if self.over:
            self.lines.append((end_state(pending, self.run.installed, self.began, self.run.checked), {}))
            self.draw()

    def clear(self):
        """Never raises: it is called from the window's event loop and from the start of an action."""
        shown, self.run = self.run is not None, None
        if shown:
            try:
                self.on_shown(False, False)
            except Exception as error:
                debug(f"The plain status line could not be shown: {error!r}")

    @_safely
    def tick(self):
        """Once per look at the event queue, however many events it held."""
        if self.run is None or self.over:
            return
        if self.dirty:
            self.draw()
        elif int(self._elapsed()) != self.second:
            self._draw_time()

    def _stop(self):
        self.ended_at, self.stopping = time.monotonic(), False
        self.draw()

    def _elapsed(self):
        return (self.ended_at if self.ended_at is not None else time.monotonic()) - self.started_at

    def _draw_time(self):
        self.second = int(self._elapsed())
        self.time.configure(text=t("run.took" if self.over else "run.elapsed", time=duration(self._elapsed())))

    @_safely
    def resized(self):
        """The window is higher or lower than when the steps were drawn."""
        if self.run and self.short() != self.drawn_short:
            self.draw()

    def draw(self):
        self.dirty, self.drawn_short = False, self.short()
        run = self.run

        def number(value):
            return grouped(value, t("number.group"))
        title = f"{self.about['name']} {self.about['version']}".strip()
        if self.count > 1:
            title += " (" + t("run.package", index=self.index, count=self.count) + ")"
        self.title.configure(text=title)
        self._draw_time()
        # The rows are built again only when a step changes; a count changes in place.
        steps = [step for step in run.steps if step["state"] in ("failed", "stopped")] if self.over and self.drawn_short else run.steps
        shape = (run.way, tuple((step["id"], step["state"]) for step in steps))
        if shape != self.shape:
            self.shape, self.widgets = shape, []
            for widget in self.rows.winfo_children():
                widget.destroy()
            for i, step in enumerate(steps):
                state = step["state"]
                mark = {"failed": "StepFailed.TLabel", "open": "Muted.TLabel"}.get(state, "StepMark.TLabel")
                ttk.Label(self.rows, text=MARKS[state], style=mark, width=2).grid(row=2 * i, column=0, sticky="w")
                name = "write" if step["id"] == "place" and run.way == "direct" else step["id"]
                ttk.Label(self.rows, text=t("step." + name), style=NAME_STYLES[state]).grid(row=2 * i, column=1, sticky="w")
                note = ttk.Label(self.rows, style="Muted.TLabel")
                note.grid(row=2 * i, column=2, sticky="w", padx=(16, 0))
                self.widgets.append((note, ttk.Progressbar(self.rows, mode="determinate") if state == "running" else None))
        for i, (step, (note, bar)) in enumerate(zip(steps, self.widgets)):
            if step["state"] in ("running", "failed", "stopped") and step["total"]:
                note.configure(text=f"{number(step['done'])} / {number(step['total'])}")
            elif step["id"] == "compare" and step["state"] == "done" and run.changed:
                note.configure(text=t("step.changed" if run.changed[0] < run.changed[1] else "step.changedAll", count=number(run.changed[0]), total=number(run.changed[1])))
            else:
                note.configure(text="")
            if bar is not None:
                bar.configure(maximum=max(1, step["total"]), value=step["done"])
                if step["total"]:
                    bar.grid(row=2 * i + 1, column=1, columnspan=2, sticky="ew", pady=(1, 3))
                else:
                    bar.grid_remove()
        state = run.card_state()
        text = t("action.cancelling") if self.stopping else t("state." + state)
        if not self.stopping and state in ("untouched", "unread", "oldWorks", "notReplaced"):
            text += " " + t("state.canCancel")
        self._line(self.state, "" if self.over else text)
        self._line(self.outcome, "" if not self.over else "\n".join(t(key, **{name: number(value) if isinstance(value, int) else value for name, value in values.items()})
                                           for key, values in self.lines))
        self.on_shown(True, self.over)

    @staticmethod
    def _line(label, text):
        label.configure(text=text)
        if text and not label.winfo_manager():
            label.pack(anchor="w", fill="x", pady=(4, 0))
        elif not text and label.winfo_manager():
            label.pack_forget()
