"""The computer is kept awake while a card is written, on each system with a stand-in for its own way."""
import ctypes
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import awake
from core import Cancelled
from test_system_tabs import Window


class Process:
    """A command of the system that runs until it is ended, or ends by itself at once with `code`."""
    def __init__(self, code, command, options, late):
        self.code, self.command, self.options, self.late, self.calls = code, command, options, late, []
        self.stdin = SimpleNamespace(close=lambda: self.calls.append("close"))
        self.over = threading.Event()

    def wait(self):
        if self.code is None or self.late:
            self.over.wait(60)
        return self.code or -9

    def kill(self):
        self.calls.append("kill")
        self.over.set()


class Awake(unittest.TestCase):
    def held(self, system, code=None, fail=None, late=False):
        """What was started and set around one action, and what was refused. `late`: the command's end is noticed
        only after the action."""
        started, refused, states, told = [], [], [], threading.Event()

        def state(flags):
            states.append((flags, threading.get_ident()))
            return 0 if fail == "state" else 0x80000000

        def start(command, **options):
            if fail == "missing":
                raise FileNotFoundError(command[0])
            started.append(Process(code, command, options, late))
            return started[-1]

        def refuse(error):
            refused.append(str(error))
            told.set()
        if fail == "thread":
            no_thread = patch("awake.threading.Thread.start", side_effect=RuntimeError("can't start new thread"))
            no_thread.start()
            self.addCleanup(no_thread.stop)
        kernel = SimpleNamespace(kernel32=SimpleNamespace(SetThreadExecutionState=state))
        with patch.object(sys, "platform", system), patch.object(ctypes, "windll", kernel, create=True), patch("awake.subprocess.Popen", start):
            try:
                with awake.awake(refuse):
                    states.append("the action")
                    if code is not None and not late:
                        self.assertTrue(told.wait(60), "said while the action runs, not after it")
                    if fail == "action":
                        raise ValueError("the card is gone")
            except ValueError as error:
                self.assertEqual(str(error), "the card is gone")
        self.watched()
        return started, states, refused

    def watched(self):
        """Every end of a command has been noticed."""
        for watcher in [thread for thread in threading.enumerate() if thread.name == "awake"]:
            watcher.join(60)
            self.assertFalse(watcher.is_alive())

    def test_windows(self):
        for fail in (None, "action"):
            started, states, refused = self.held("win32", fail=fail)
            here = threading.get_ident()
            self.assertEqual((started, states, refused), ([], [(0x80000003, here), "the action", (0x80000000, here)], []), "set and given back in the thread that writes")

    def test_macos_and_linux(self):
        for system, command in (("darwin", ["caffeinate", "-d", "-i", "-w", str(os.getpid())]),
                                ("linux", ["systemd-inhibit", "--what=idle:sleep", "--who=Rotorflight Updater", "--why=Writing a radio card", "--mode=block", "cat"])):
            for fail in (None, "action"):
                with self.subTest(system, fail=fail):
                    started, states, refused = self.held(system, fail=fail)
                    self.assertEqual([process.command for process in started], [command])
                    self.assertEqual((started[0].calls, states, refused), (["kill", "close"], ["the action"], []))

    def test_a_system_that_cannot_do_it(self):
        for system, options, said in (("win32", dict(fail="state"), "SetThreadExecutionState"), ("darwin", dict(fail="missing"), "caffeinate"),
                                      ("linux", dict(fail="missing"), "systemd-inhibit"), ("linux", dict(code=1), "systemd-inhibit: 1"),
                                      ("linux", dict(code=1, late=True), "systemd-inhibit: 1")):
            with self.subTest(system, **options):
                _, states, refused = self.held(system, **options)
                self.assertIn("the action", states, "it is done all the same")
                self.assertEqual(refused, [said])

    def test_a_command_nobody_can_watch_is_ended(self):
        started, states, refused = self.held("linux", fail="thread")
        self.assertEqual((started[0].calls, states, refused), (["kill", "close"], ["the action"], ["can't start new thread"]))

    def test_the_packaged_apps_libraries_are_not_for_the_systems_command(self):
        for environment, expected in (({"LD_LIBRARY_PATH": "/app", "LD_LIBRARY_PATH_ORIG": "/own"}, "/own"), ({"LD_LIBRARY_PATH": "/app"}, None)):
            with patch.dict(os.environ, environment, clear=True), patch.object(sys, "frozen", True, create=True):
                started, _, _ = self.held("linux")
            self.assertEqual(started[0].options["env"].get("LD_LIBRARY_PATH"), expected)

    def test_a_real_command_ends_with_the_action_and_with_the_app(self):
        """In place of the system's own command one that waits for the end of its input, as `cat` does."""
        with tempfile.TemporaryDirectory() as folder:
            ended = Path(folder) / "ended"
            waits = [sys.executable, "-c", f"import os, sys; sys.stdin.read(); open({str(ended) + '.new'!r}, 'w').close(); os.rename({str(ended) + '.new'!r}, {str(ended)!r})"]
            processes, refused, start = [], [], subprocess.Popen
            with patch("awake.subprocess.Popen", lambda *args, **options: processes.append(start(*args, **options)) or processes[-1]):
                awake._command(waits, refused.append)()
            code = processes[0].wait(60)
            self.watched()
            if sys.platform != "win32":  # where a killed process ends with 1; this way is not taken there
                self.assertEqual((code, refused), (-9, []))
            self.assertFalse(ended.exists(), "ended at once, not at the end of its input")
            app = f"import sys, time; sys.path.insert(0, {str(Path(awake.__file__).parent)!r}); import awake; awake._command({waits!r}, print); print('held', flush=True); time.sleep(600)"
            killed = subprocess.Popen([sys.executable, "-c", app], stdout=subprocess.PIPE)
            try:
                self.assertEqual(killed.stdout.readline().strip(), b"held")
                self.assertFalse(ended.exists())
            finally:
                killed.kill()
                killed.wait(60)
                killed.stdout.close()
            end = time.monotonic() + 60
            while not ended.exists():
                self.assertLess(time.monotonic(), end, "it outlives the app")
                time.sleep(0.05)

    @unittest.skipUnless(sys.platform == "win32", "Windows")
    def test_what_windows_says_itself(self):
        state = ctypes.windll.kernel32.SetThreadExecutionState
        state.argtypes, state.restype = [ctypes.c_uint], ctypes.c_uint
        with awake.awake(self.fail):
            self.assertEqual(state(0x80000003), 0x80000003, "it answers with what was set before")
        self.assertEqual(state(0x80000000), 0x80000000)


class Worker(Window):
    def run_action(self, action, stop):
        """One action of the app to its end; what the log says afterwards."""
        self.order = []

        class Held:
            def __enter__(held):
                self.order.append("held")

            def __exit__(held, *_):
                self.order.append("released")
        with patch("app.awake", lambda refused: Held()), patch.object(self.app, "inspect"), patch.object(self.app, "inspect_after"):
            self.app.worker(action, lambda _result: self.order.append("done"), stop=stop)
            end = time.monotonic() + 30
            while self.app.busy:
                self.assertLess(time.monotonic(), end)
                self.app.poll()
                time.sleep(0.01)
        for event in self.root.tk.splitlist(self.root.tk.call("after", "info")):
            self.root.after_cancel(event)

    def test_only_an_action_on_the_card_holds_it_and_each_end_releases_it(self):
        def failing(error):
            def action():
                raise error
            return action
        self.run_action(lambda: self.order.append("written"), threading.Event())
        self.assertEqual(self.order, ["held", "written", "released", "done"])
        for error in (OSError("the card is gone"), Cancelled("Staging package", True)):
            self.run_action(failing(error), threading.Event())
            self.assertEqual(self.order, ["held", "released"], repr(error))
        self.run_action(lambda: None, None)
        self.assertEqual(self.order, ["done"], "a list is read without it")

    def test_a_refusal_is_one_line_of_the_log(self):
        with patch("awake._hold", side_effect=FileNotFoundError("caffeinate")), patch.object(self.app, "inspect"):
            self.app.worker(lambda: None, stop=threading.Event())
            end = time.monotonic() + 30
            while self.app.busy:
                self.assertLess(time.monotonic(), end)
                self.app.poll()
                time.sleep(0.01)
        for event in self.root.tk.splitlist(self.root.tk.call("after", "info")):
            self.root.after_cancel(event)
        self.assertEqual(self.log().count("This computer could not be kept awake (caffeinate)."), 1)


if __name__ == "__main__":
    unittest.main()
