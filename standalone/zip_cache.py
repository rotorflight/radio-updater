"""The last downloaded ZIP of each package, kept in the user's cache folder so that a second
installation or a Resume need not download it again. Its bytes are as trusted as those of a
download: the caller checks size and SHA-256 every time. Nothing here may fail a download: a folder
that cannot be used only means that the ZIP is fetched. The web page: src/zip-cache.ts."""
import os
from pathlib import Path
import sys
import tempfile

from diagnostics import debug


def cache_folder():
    if sys.platform == "win32":
        return Path(os.environ.get("LOCALAPPDATA") or Path.home()) / "Rotorflight Radio Updater" / "zips"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Caches" / "Rotorflight Radio Updater" / "zips"
    return Path(os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache") / "rotorflight-updater" / "zips"


class ZipCache:
    def __init__(self, folder=None):
        self.folder = Path(folder) if folder else cache_folder()

    def path(self, release):
        return self.folder / f"{release['packageId']}-{release['sha256']}.zip"

    def get(self, release):
        try:
            with open(self.path(release), "rb") as handle:
                return handle.read(release["size"] + 1)
        except OSError:
            return None

    def put(self, release, data):
        """Keeps a verified ZIP and lets the package's previous one go."""
        part = None
        try:
            self.folder.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=self.folder, suffix=".part", delete=False) as handle:
                part = Path(handle.name)
                handle.write(data)
            os.replace(part, self.path(release))
            for kept in self.folder.glob(f"{release['packageId']}-*.zip"):
                if kept != self.path(release):
                    kept.unlink(missing_ok=True)
            debug(f"Kept for the next time: {release['asset']}")
        except OSError as error:
            debug(f"ZIP not kept: {error}")
            try:
                if part:
                    part.unlink(missing_ok=True)
            except OSError:
                pass  # "Clear cache" removes it

    def drop(self, release):
        try:
            self.path(release).unlink(missing_ok=True)
        except OSError:
            pass  # read again and refused again

    def clear(self):
        """Removes the kept ZIPs, and nothing else that may lie in the folder."""
        for pattern in ("*.zip", "*.part"):
            for kept in self.folder.glob(pattern):
                kept.unlink(missing_ok=True)
