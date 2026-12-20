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
        kernel = ctypes.windll.kernel32
        kind = kernel.GetDriveTypeW
        # An empty card-reader slot must not raise a "No disk in drive" dialog.
        previous = kernel.SetErrorMode(0x0001 | 0x8000)  # SEM_FAILCRITICALERRORS | SEM_NOOPENFILEERRORBOX
    except (AttributeError, OSError):
        kind, kernel, previous = None, None, None
    try:
        yield from _windows_letters(kind)
    finally:
        if kernel is not None:
            kernel.SetErrorMode(previous)


def _windows_letters(kind):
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


def _mac_network_mounts():
    """Mount points of network file systems, from `mount` ("... on /Volumes/x (smbfs, ...)")."""
    try:
        import subprocess
        text = subprocess.run(["mount"], capture_output=True, text=True, timeout=5).stdout
    except (OSError, ValueError):
        return set()
    found = set()
    for line in text.splitlines():
        match = re.match(r".+? on (.+) \((\w+)", line)
        if match and match[2] in ("smbfs", "afpfs", "nfs", "webdav", "ftp", "cifs", "autofs"):
            found.add(match[1])
    return found


def roots():
    if sys.platform == "win32":
        return list(_windows_roots())
    if sys.platform == "darwin":
        base = "/Volumes"
        network = _mac_network_mounts()
        try:
            return [entry.path for entry in os.scandir(base)
                    if entry.is_dir() and not entry.is_symlink() and entry.path not in network]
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


# A radio on USB that is not in storage mode, by the IDs its firmware uses (EdgeTX
# radio/src/targets/common/arm/stm32/usbd_desc.c; the Ethos debug port as in ethos_usb).
EDGETX_JOYSTICK = (0x1209, 0x4F54)
ETHOS_DEBUG = (0x0483, 0x5750)
# EdgeTX's serial mode uses 0483:5740, ST's generic serial ID, which a flight controller uses
# too, so it is not taken as a sign of a radio.


def usb_hint(hid_entries=None, serial_ports=None):
    """"edgetx-joystick", "ethos-debug" or None, for a radio connected without
    its card showing. Missing libraries mean no hint, never an error."""
    if hid_entries is None:
        try:
            import hid
            hid_entries = [(e.get("vendor_id"), e.get("product_id")) for e in hid.enumerate()]
        except Exception:
            hid_entries = []
    if serial_ports is None:
        try:
            from serial.tools import list_ports
            serial_ports = [(p.vid, p.pid) for p in list_ports.comports()]
        except Exception:
            serial_ports = []
    # An Ethos radio's HID device (5750, or 5740 while it re-enumerates) or its debug serial port;
    # the serial 5740 is ST's generic ID and stays out.
    if ETHOS_DEBUG in hid_entries or (0x0483, 0x5740) in hid_entries or ETHOS_DEBUG in serial_ports:
        return "ethos-debug"
    if EDGETX_JOYSTICK in hid_entries:
        return "edgetx-joystick"
    return None
