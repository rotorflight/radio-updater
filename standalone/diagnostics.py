"""Diagnostics, the same as the web page's src/trace.ts; named so as not to shadow Python's own
trace module. Every step goes through traced(): a step that takes longer than a few seconds is
named in the activity log while it is still running, so an app that seems to hang says what it is
waiting for. The duration of every step and the file or count it worked on are written only while
the debug log is switched on."""
import itertools
import threading
import time

_sink = None
_verbose = False
_slow_after = 5.0
_repeat_every = 10.0
_running = {}  # step id -> [label, start, next notice]
_lock = threading.Lock()
_ids = itertools.count()
_watcher = None


def set_sink(sink):
    """Where the lines go: a callable taking one line, safe to call from any thread; None for nowhere."""
    global _sink
    _sink = sink


def set_verbose(on):
    global _verbose
    _verbose = bool(on)


def is_verbose():
    return _verbose


def set_slow_thresholds(first, repeat):
    """For tests: after how many seconds a step is named, and how often again."""
    global _slow_after, _repeat_every
    _slow_after, _repeat_every = first, repeat


def note(message):
    """A line written always."""
    sink = _sink
    if sink:
        sink(message)


def debug(message):
    """A line written only while the debug log is on."""
    if _verbose:
        note(message)


def _watch():
    while True:
        time.sleep(min(0.25, _slow_after / 4 or 0.25))
        now = time.monotonic()
        due = []
        with _lock:
            for step in _running.values():
                if now >= step[2]:
                    due.append((step[0], now - step[1]))
                    step[2] = now + _repeat_every
        for label, waited in due:
            note(f"Still waiting: {label} ({round(waited)} s)")


def _elapsed(start):
    return f"{round((time.monotonic() - start) * 1000)} ms"


def traced(label, work, absent=None):
    """Run work() as one named step; returns its result, raises its error. `absent(result)` true
    means the thing looked for is not there, which the web page's store reports as NotFoundError."""
    global _watcher
    start = time.monotonic()
    step = next(_ids)
    if _sink is not None:
        with _lock:
            _running[step] = [label, start, start + _slow_after]
            if _watcher is None:
                _watcher = threading.Thread(target=_watch, name="trace-watch", daemon=True)
                _watcher.start()
    try:
        value = work()
        debug(f"{label} | not there after {_elapsed(start)}" if absent and absent(value) else f"{label} | {_elapsed(start)}")
        return value
    except FileNotFoundError:
        # A missing file is the normal answer to most probes, not an error.
        debug(f"{label} | not there after {_elapsed(start)}")
        raise
    except Exception as error:
        debug(f"{label} | failed after {_elapsed(start)}: {error}")
        raise
    finally:
        with _lock:
            _running.pop(step, None)
