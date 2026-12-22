"""The steps of a run as the pilot sees them, derived from the progress events the run reports. It only
reads: nothing here can change, stop or delay an installation, and an event it does not know changes
nothing. The web page's steps.ts is the same; test/step-cases.json holds both to it."""

ORDER = ("download", "build", "locate", "compare", "prepare", "place", "verify", "finish", "discard")
PHASES = {
    "Downloading selected source commit": "build",
    "Building development package": "build",
    "Development package verified": "build",
    "Checking the card": "compare",
    "Checking archive": "compare",
    "Comparing with the card": "compare",
    "Unchanged files": "compare",
    "Checking free space": "compare",
    "Verifying staging": "locate",
    "Staging package": "prepare",
    "Checking allocation": "place",
    "Removing obsolete package files": "place",
    "Installing code and resources": "place",
    "Verifying code and resources": "verify",
    "Restoring entry files": "finish",
    "Verifying installation": "finish",
    "Removing temporary files": "finish",
    "Installation complete": "finish",
}
# The phases whose count is one of files; the others count bytes, or nothing worth showing.
COUNTED = {"Comparing with the card", "Verifying staging", "Staging package", "Removing obsolete package files",
           "Installing code and resources", "Verifying code and resources", "Restoring entry files",
           "Verifying installation", "Removing temporary files"}

KEEP = object()  # an event that says nothing about the journal


def _step(name):
    return {"id": name, "state": "open", "done": 0, "total": 0}


class Run:
    """way: "staged" (beside a version that keeps working), "direct" (onto a card without the package),
    "resume" or "discard". installed: whether the card holds an installed version, as read before the
    run. journal: the phase of the journal on the card, as last reported; for a Resume the one it starts
    from. checked: whether this run has read the installed files itself: a journal that says
    "complete" is no proof. source: "download" or "build", if getting the package is part of the run. The list is what the
    run is expected to do; the events correct it."""

    def __init__(self, way, installed=False, journal=None, source=None):
        names = {"discard": ["discard"], "direct": ["compare", "place", "verify", "finish"],
                 "staged": ["compare", "prepare", "place", "verify", "finish"]}.get(way) or {
                     "complete": ["locate", "finish"],
                     "staging": ["locate", "prepare", "place", "verify", "finish"]}.get(journal, ["locate", "place", "verify", "finish"])
        self.way, self.installed, self.journal = way, installed, journal
        self.steps = [_step(name) for name in ([source] if source else []) + names]
        self.read = False  # whether this run has reported the journal itself; until then it is the one read before the run
        self.checked = False
        self.changed = None  # from the comparison: (files that have to be written, of all); the final check may add some of the same size

    def enter(self, name):
        """The run is at this step now: those before it are done, those after it are still to come."""
        names = [step["id"] for step in self.steps]
        if name in names:
            at = names.index(name)
        else:
            at = next((i for i, other in enumerate(names) if ORDER.index(other) > ORDER.index(name)), len(names))
            self.steps.insert(at, _step(name))
        current = self.steps[at]
        if current["state"] != "running":
            current["done"] = current["total"] = 0
        for i, step in enumerate(self.steps):
            step["state"] = "done" if i < at else "running" if i == at else "open"
        return current

    def observe(self, phase, done, total, journal=KEEP):
        name = PHASES.get(phase)
        if name is None:
            return
        if journal is not KEEP:
            self.journal, self.read = journal, True
        # Reported only after the last check, except by a discard, which checks nothing.
        if self.way != "discard" and phase in ("Removing temporary files", "Installation complete"):
            self.checked = True
        if self.way == "discard":
            name = "discard"
        elif self.way == "resume" and name == "compare":
            name = "locate"
        # Nothing was prepared: the files are written straight to their place.
        if name == "place" and any(step["id"] == "prepare" and step["state"] == "open" for step in self.steps):
            self.steps = [step for step in self.steps if step["id"] != "prepare"]
            if self.way == "staged":
                self.way = "direct"
        if name == "prepare" and self.way == "direct":
            self.way = "staged"
        current = self.enter(name)
        if phase == "Unchanged files":
            self.changed = (total - done, total)
        current["done"], current["total"] = (done, total) if phase in COUNTED else (0, 0)
        if phase == "Installation complete":
            self.finish()

    def finish(self):
        for step in self.steps:
            step["state"] = "done"

    def end(self, state):
        """The step the run was at is the one it "failed" or was "stopped" at."""
        for wanted in ("running", "open"):
            for step in self.steps:
                if step["state"] == wanted:
                    step["state"] = state
                    return

    def card_state(self):
        """What is on the card while the run goes on, from the journal it reports. From the step that
        replaces the files the software counts as incomplete, also in the moments before the first
        file is touched."""
        if self.way == "discard":
            return "discard"
        if self.journal == "complete":
            return "finished" if self.checked else "checking"
        placing = any(step["id"] == "place" and step["state"] == "running" for step in self.steps)
        if self.journal == "applying" or (self.journal and placing):
            return "incomplete"
        if not self.journal:
            return "untouched"
        if self.way == "resume" and not self.read:
            return "unread"
        return "oldWorks" if self.installed else "notReplaced"


UNREADABLE = "unreadable"


def end_state(pending, installed, began, checked):
    """After a run that failed or was cancelled, from the journal read from the card again: None when it
    holds none, UNREADABLE when the card could not be read. began: the run had written to the card;
    checked: see Run."""
    if pending == UNREADABLE:
        return "end.unreadable"
    if pending is None:
        return "end.none" if began else "end.untouched"
    if pending == "applying":
        return "end.incomplete"
    if pending == "complete":
        return "end.finished" if checked else "end.unchecked"
    return "end.oldWorks" if installed else "end.notReplaced"


def duration(seconds):
    """1:05, 1:02:03"""
    seconds = max(0, int(seconds))
    minutes, seconds = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes}:{seconds:02d}"
    return f"{minutes // 60}:{minutes % 60:02d}:{seconds:02d}"


def grouped(value, separator):
    """1769 as 1,769 or 1.769 (i18n: number.group)."""
    return f"{value:,}".replace(",", separator)
