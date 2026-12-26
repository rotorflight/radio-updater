"""A card as macOS keeps it on FAT, for the tests.

FAT has no place for extended attributes, so macOS puts them into a companion file: `._name` beside
`name`, for files and folders. The kernel looks after it (xnu, bsd/vfs/kpi_vfs.c and vfs_subr.c):
removing `name` removes `._name` too, renaming takes it along (and removes one left at the
destination), and a folder in which only companions are left can be removed. An operation on `._name`
itself touches nothing else. test_mac_companions.py holds these rules against a real FAT image on macOS.
"""
import contextlib
import errno
import os
from pathlib import Path
from unittest.mock import patch


def companion(path):
    path = Path(path)
    return path.with_name("._" + path.name)


class _Listing(list):
    """What os.scandir returns, in the order the card gives it."""
    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def close(self):
        pass


def _attribute(path):
    """Stores an extended attribute, which makes macOS itself write the companion on a FAT card."""
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    libc.setxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
    if libc.setxattr(os.fsencode(path), b"org.rotorflight.test", b"1", 1, 0, 0):
        raise OSError(ctypes.get_errno(), "setxattr failed", str(path))


@contextlib.contextmanager
def mac_card(root, companions_first=False, before=lambda: None, kernel=False):
    """Every file and folder made below root through `os` gets its companion, and the companion
    follows it. companions_first: a listing names the companions before their files, not behind them.
    before: called ahead of every change of the card; it raises to cut the work short there.
    kernel: root is a FAT volume on macOS; only the attribute is stored, the system does the rest."""
    root = os.path.realpath(root)
    real = {name: getattr(os, name) for name in ("open", "mkdir", "unlink", "rmdir", "replace", "scandir")}

    inside = os.path.normcase(root) + os.sep

    def below(path):
        return os.path.normcase(os.path.abspath(path)).startswith(inside)

    def owner(path):
        return below(path) and not Path(path).name.startswith("._")

    def make(path):
        if kernel:
            _attribute(path)
        else:
            os.close(real["open"](companion(path), os.O_CREAT | os.O_WRONLY, 0o600))

    def drop(path):
        with contextlib.suppress(FileNotFoundError):
            real["unlink"](companion(path))

    def opened(path, flags, *args, **kwargs):
        new = flags & os.O_CREAT and below(path) and not os.path.lexists(path)
        if new:
            before()
        handle = real["open"](path, flags, *args, **kwargs)
        if new and owner(path):
            make(path)
        return handle

    def mkdir(path, *args, **kwargs):
        if below(path):
            before()
        real["mkdir"](path, *args, **kwargs)
        if owner(path):
            make(path)

    def unlink(path, *args, **kwargs):
        if below(path) and os.path.lexists(path):
            before()
        real["unlink"](path, *args, **kwargs)
        if owner(path) and not kernel:
            drop(path)

    def rmdir(path, *args, **kwargs):
        if below(path):
            before()
        try:
            real["rmdir"](path, *args, **kwargs)
        except OSError as error:
            names = os.listdir(path) if not kernel and below(path) and error.errno in (errno.ENOTEMPTY, errno.EEXIST) else []
            if not names or any(not name.startswith("._") or name.startswith("._._") for name in names):
                raise
            for name in names:
                real["unlink"](os.path.join(path, name))
            real["rmdir"](path, *args, **kwargs)
        if owner(path) and not kernel:
            drop(path)

    def replace(source, destination, *args, **kwargs):
        if below(source):
            before()
        follows = owner(source) and not kernel
        real["replace"](source, destination, *args, **kwargs)
        if follows and os.path.lexists(companion(source)):
            real["replace"](companion(source), companion(destination))
        elif follows:
            drop(destination)

    def scandir(path="."):
        with real["scandir"](path) as found:
            entries = _Listing(sorted(found, key=lambda entry: entry.name))
        entries.sort(key=lambda entry: entry.name.startswith("._") != companions_first)
        return entries

    changed = dict(open=opened, mkdir=mkdir, unlink=unlink, rmdir=rmdir, replace=replace)
    with patch.multiple(os, **changed, **({} if kernel else {"scandir": scandir})):
        yield
