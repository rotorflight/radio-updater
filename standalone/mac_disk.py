"""Runs hdiutil for the tests, and says who holds the disk of an image when it fails.

macOS refuses to eject a disk ("Resource busy") while any process has a device node of it open, also
with -force and also after the volume is unmounted. An open file on the volume is not what it counts
then. Who it was cannot be told afterwards, so it is asked at once and written into the log. Nothing
here runs when hdiutil succeeds, and the failure stays the failure it was.
"""
import contextlib
from datetime import datetime, timedelta
import glob
import subprocess
import sys

LOGGED = 'process == "diskarbitrationd" OR process == "storagekitd" OR process == "diskutil"'
NAMES = ("diskutil", "storagekit", "diskarb", "diskimages", "hdiutil", "ankaupd", "msdos", "livefs", "userfs", "fskit", "xprotect")


def nodes():
    return set(glob.glob("/dev/disk*") + glob.glob("/dev/rdisk*"))


def say(title, text=""):
    print(f"--- {title}", *[text] * bool(text), sep="\n", file=sys.stderr, flush=True)


def answer(process, seconds, lines=300):
    """The last lines a command said. It may be missing, refuse or hang: that is said, and nothing is raised."""
    if isinstance(process, OSError):
        return f"(did not start: {process})"
    try:
        text = process.communicate(timeout=seconds)[0]
    except subprocess.TimeoutExpired:
        with contextlib.suppress(OSError):  # one that runs as root is not ours to end
            process.kill()
        return f"(no answer within {seconds} s)"
    said = text.rstrip().splitlines()
    return "\n".join([f"({len(said) - lines} lines before these)"] * (len(said) > lines) + said[-lines:] + [f"(exit {process.returncode})"])


def start(*command):
    try:
        return subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    except OSError as error:
        return error


def who_holds(before, since):
    """before: the device nodes there were ahead of the image. since: when hdiutil was called."""
    now, disk = datetime.now(), sorted(nodes() - before)
    say(f"hdiutil failed, called {since:%H:%M:%S}, now {now:%H:%M:%S.%f}; device nodes that are new since the image: {' '.join(disk) or 'none'}")
    # A holder can let go within a second, so both are started before anything is read.
    processes = start("/bin/ps", "-axo", "pid,ppid,user,etime,command")
    holders = start("/usr/bin/sudo", "-n", "/usr/sbin/lsof", "-n", "-P", "+c", "0", "-f", "--", *disk) if disk else None
    title, *listed = answer(processes, 20, 5000).splitlines()
    say("processes that have to do with disks", "\n".join([title] + [line for line in listed if any(name in line.lower() for name in NAMES)]))
    if holders:
        say("lsof of the device nodes, as root", answer(holders, 60))
    say("mounted", answer(start("/sbin/mount"), 20))
    say("a job of the virtual machine that asks diskutil about every disk",
        answer(start("/bin/launchctl", "print", "system/com.veertu.anka.addons.ankaupd"), 20))
    begin, end = (f"{moment:%Y-%m-%d %H:%M:%S}" for moment in (since - timedelta(seconds=15), now + timedelta(seconds=1)))
    say(f"log from {begin} to {end}", answer(start("/usr/bin/log", "show", "--info", "--style", "compact", "--start", begin, "--end", end, "--predicate", LOGGED), 90))
    say("end")


def hdiutil(*command, before):
    since = datetime.now()
    try:
        subprocess.run(["hdiutil", *command], check=True)
    except subprocess.CalledProcessError:
        try:
            who_holds(before, since)
        except Exception as error:  # the failure of hdiutil is the one to report
            with contextlib.suppress(Exception):
                say(f"who holds the disk could not be asked: {error!r}")
        raise
