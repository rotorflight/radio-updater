"""Errors that point to the card itself. The updater never repairs a card: the text sends the pilot
to the operating system's own check. The same rule as the web page's src/card-fault.ts."""
import errno

from core import SourceMissing

READ_BACK = ("File verification failed: ", "Staging verification failed: ", "Updater state verification failed")
# Windows: data error (CRC), the device gave an I/O error, the file or folder is corrupted, the disk structure is.
WINDOWS = (23, 483, 1117, 1392, 1393)


def may_be_card_fault(error):
    """Whether an installation stopped because the card did not give back what was written to it, or
    refused a file call. The computer's own files and the network can fail with the same errors, so
    the refusal has to come from a card access (core.from_card). SourceMissing is no such case: a file is missing there, none was damaged."""
    if isinstance(error, SourceMissing):
        return False
    if isinstance(error, OSError):
        return getattr(error, "from_card", False) and (error.errno == errno.EIO or getattr(error, "winerror", None) in WINDOWS)
    return isinstance(error, ValueError) and str(error).startswith(READ_BACK)
