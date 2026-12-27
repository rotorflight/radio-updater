"""Keeps the computer from going to sleep while a card is written, as the web page does with the browser's Screen
Wake Lock. Each system has its own way, and each of them ends with the app if it is killed."""
from contextlib import contextmanager
import os
import subprocess
import sys
import threading

from diagnostics import debug

# The display too: with it off, a notebook on its battery goes to sleep all the same (Modern Standby).
CONTINUOUS, SYSTEM, DISPLAY = 0x80000000, 0x00000001, 0x00000002


def _windows():
    """Holds for the thread that asks, until it asks again or ends."""
    import ctypes
    state = ctypes.windll.kernel32.SetThreadExecutionState
    state.argtypes, state.restype = [ctypes.c_uint], ctypes.c_uint
    if not state(CONTINUOUS | SYSTEM | DISPLAY):
        raise OSError("SetThreadExecutionState")
    return lambda: state(CONTINUOUS)


def _command(command, refused):
    """A command of the system that holds for as long as it runs. Nobody waits for it but a thread of its own."""
    environment = dict(os.environ)
    if "LD_LIBRARY_PATH_ORIG" in environment:  # the packaged app's own libraries are not for it
        environment["LD_LIBRARY_PATH"] = environment.pop("LD_LIBRARY_PATH_ORIG")
    elif getattr(sys, "frozen", False):
        environment.pop("LD_LIBRARY_PATH", None)
    # Its input is a pipe from the app: it ends when the app does.
    process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=environment)
    released = threading.Event()

    def watch():
        code = process.wait()
        if code > 0 or not released.is_set():  # ended by itself, also just before a short action; killed is below 0
            refused(OSError(f"{command[0]}: {code}"))

    def release():
        released.set()
        try:
            process.kill()
        finally:
            process.stdin.close()
    try:
        threading.Thread(target=watch, name="awake", daemon=True).start()
    except RuntimeError:  # no thread to be had; the caller gets no way to end it
        release()
        raise
    return release


def _hold(refused):
    if sys.platform == "win32":
        return _windows()
    if sys.platform == "darwin":
        return _command(["caffeinate", "-d", "-i", "-w", str(os.getpid())], refused)
    return _command(["systemd-inhibit", "--what=idle:sleep", "--who=Rotorflight Updater", "--why=Writing a radio card", "--mode=block", "cat"], refused)


@contextmanager
def awake(refused):
    """`refused(error)`, from any thread: the system does not do it. What is done meanwhile goes on all the same."""
    try:
        release = _hold(refused)
    except Exception as error:
        refused(error)
        release = None
    try:
        yield
    finally:
        if release:
            try:
                release()
            except Exception as error:  # it ends with the app at the latest
                debug(f"The computer is still kept awake: {error}")
