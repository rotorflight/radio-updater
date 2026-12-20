"""Switches an Ethos radio from its USB debug mode into USB storage mode, as the Ethos suite
updater does: the documented device (VID 0x0483, PID 0x5750) gets HID report 0 with
0x81 0x69; the card then appears as a drive. If the radio's debug serial port is still there
after a while, the request is sent once more."""
import time

VID, PID = 0x0483, 0x5750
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
        return any(entry.get("vendor_id") == VID and entry.get("product_id") == PID for entry in hid.enumerate())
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
    device = hid.device()
    device.open(VID, PID)
    try:
        device.write(REQUEST)
    finally:
        device.close()


def switch_and_wait(find_cards, timeout=60, resend_after=20, poll=1.0, clock=time.monotonic, sleep=time.sleep):
    """Send the request, then wait up to `timeout` seconds for a new Ethos card.

    `find_cards` returns [(path, info)]; cards already mounted before the switch do not count.
    Returns the new card's path, or None."""
    before = {path for path, _info in find_cards()}
    send_request()
    start, resent = clock(), False
    while clock() - start < timeout:
        sleep(poll)
        for path, info in find_cards():
            if info["system"] == "Ethos" and path not in before:
                return path
        if not resent and clock() - start >= resend_after and debug_port_present():
            send_request()
            resent = True
    return None
