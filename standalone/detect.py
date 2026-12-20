"""Finds radio cards that are mounted on this computer, as the EdgeTX suite updater does.

Windows: every drive letter except network drives. macOS: /Volumes. Linux: up to two folder
levels below /media, /run/media, /mnt and, on a Chromebook, /mnt/chromeos/removable; network
shares are skipped. A folder counts only when core.recognise names a radio system, so an
unknown drive is never offered."""
import os
from pathlib import Path
import re
import string
import sys

from core import CardStore, recognise

LINUX_BASES = ("/media", "/run/media", "/mnt", "/mnt/chromeos/removable")
NETWORK_FS = {"nfs", "nfs4", "cifs", "smb3", "smbfs", "sshfs", "fuse.sshfs", "9p", "afs", "ceph", "glusterfs", "davfs", "fuse.rclone"}


def network_mounts(text):
    points = []
    for line in text.splitlines():
        fields = line.split()
        if len(fields) >= 3 and fields[2] in NETWORK_FS:
            points.append(re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields[1]).rstrip("/"))
    return [point for point in points if point]


def _windows_roots():
    try:
        import ctypes
        kind = ctypes.windll.kernel32.GetDriveTypeW
    except (AttributeError, OSError):
        kind = None
    for letter in string.ascii_uppercase:
        root = f"{letter}:\\"
        # 4 = DRIVE_REMOTE (a network drive), 1 = DRIVE_NO_ROOT_DIR.
        if kind is not None and kind(root) in (1, 4):
            continue
        if os.path.isdir(root):
            yield root


def _linux_roots(bases=LINUX_BASES, depth=2, mounts=None):
    if mounts is None:
        try:
            mounts = Path("/proc/mounts").read_text(encoding="utf-8", errors="replace")
        except OSError:
            mounts = ""
    network = network_mounts(mounts)
    seen = set()

    def walk(path, level):
        if any(path == m or path.startswith(m + "/") for m in network):
            return
        try:
            real = os.path.realpath(path)
        except OSError:
            return
        if real in seen:
            return
        seen.add(real)
        yield path
        if level < depth:
            try:
                children = sorted(entry.path for entry in os.scandir(path) if entry.is_dir(follow_symlinks=False))
            except OSError:
                return
            for child in children:
                yield from walk(child, level + 1)

    for base in bases:
        if os.path.isdir(base):
            for path in walk(base, 0):
                if path != base:
                    yield path


def roots():
    if sys.platform == "win32":
        return list(_windows_roots())
    if sys.platform == "darwin":
        base = "/Volumes"
        try:
            return [entry.path for entry in os.scandir(base) if entry.is_dir() and not entry.is_symlink()]
        except OSError:
            return []
    return list(_linux_roots())


def find_cards(paths=None):
    """[(path, info)] for every folder recognised as a radio card, EdgeTX first."""
    found = []
    for path in roots() if paths is None else paths:
        try:
            info = recognise(CardStore(path))
        except Exception:
            continue
        if info["system"] != "unknown":
            found.append((path, info))
    return sorted(found, key=lambda row: (row[1]["system"] != "EdgeTX", row[0]))
