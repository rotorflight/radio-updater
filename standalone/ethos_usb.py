"""Switches an Ethos radio from its USB debug mode into USB storage mode, as the Ethos suite
updater does: the documented device (VID 0x0483, PID 0x5750) gets HID report 0 with
0x81 0x69; the card then appears as a drive. If the radio's debug serial port is still there
after a while, the request is sent once more."""
import time

VID, PID = 0x0483, 0x5750
# 0x5740 is seen on some radios and firmware states while they re-enumerate.
PIDS = (0x5750, 0x5740)
REQUEST = bytes([0x00, 0x81, 0x69])

try:
    import hid
    if not hasattr(hid, "device"):
        raise ImportError("hid module without device()")
except Exception as error:  # the app still works; the button explains why it cannot switch
    hid = None
    IMPORT_ERROR = str(error)
else:
    IMPORT_ERROR = None


def available():
    return hid is not None


def connected():
    """True when an Ethos radio in debug mode is on USB (None when that cannot be told)."""
    if hid is None:
        return None
    try:
        return any(entry.get("vendor_id") == VID and entry.get("product_id") in PIDS for entry in hid.enumerate())
    except Exception:
        return None


def debug_port_present():
    try:
        from serial.tools import list_ports
        return any(port.vid == VID and port.pid == PID for port in list_ports.comports())
    except Exception:
        return None


def send_request():
    if hid is None:
        raise RuntimeError(f"USB HID is unavailable: {IMPORT_ERROR}")
    found = [entry for entry in hid.enumerate() if entry.get("vendor_id") == VID and entry.get("product_id") in PIDS]
    if not found:
        raise RuntimeError("No Ethos radio found on USB.")
    device = hid.device()
    try:
        device.open_path(found[0]["path"])
    except OSError as error:
        # Linux needs a udev rule for this device before a normal user may open it.
        raise RuntimeError(f"The Ethos radio could not be opened ({error}). On Linux, allow the user to use "
                           "USB HID device 0483:5750 (a udev rule) and connect it again.") from error
    try:
        device.write(REQUEST)
    finally:
        device.close()


STORAGE_ORDER = ("sdcard", "radio", "flash")


def pick(cards):
    """As the Ethos updater chooses: the SD card, then the internal storage, then the flash
    storage, the first that has a scripts folder; else the first new card."""
    for storage in STORAGE_ORDER:
        for path, info in cards:
            if info.get("storage") == storage and info.get("scripts"):
                return path
    return cards[0][0] if cards else None


def switch_and_wait(find_cards, timeout=60, resend_after=20, poll=1.0, clock=time.monotonic, sleep=time.sleep):
    """Send the request, then wait up to `timeout` seconds for a new Ethos card.

    `find_cards` returns [(path, info)]; cards already mounted before the switch do not count.
    Returns the new card's path, or None."""
    before = {path for path, _info in find_cards()}
    send_request()
    start, resent = clock(), False
    while clock() - start < timeout:
        sleep(poll)
        new = [(path, info) for path, info in find_cards() if info["system"] == "Ethos" and path not in before]
        if new:
            # A radio may show its internal storage and its SD card one after the other.
            sleep(poll * 2)
            new = [(path, info) for path, info in find_cards() if info["system"] == "Ethos" and path not in before] or new
            return pick(new)
        if not resent and clock() - start >= resend_after and debug_port_present():
            send_request()
            resent = True
    return None
