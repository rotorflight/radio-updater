"""Build the portable desktop app with the active Python/PyInstaller environment."""
import argparse
import hashlib
import json
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import zipfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle-packages", action="store_true")
    options = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    metadata = root / "dist" / "catalog.json"
    if not metadata.is_file():
        raise SystemExit("Run npm run catalog:metadata before packaging.")
    version = json.loads((root / "package.json").read_text(encoding="utf-8-sig"))["version"]
    platform_name = {"Windows": "win32", "Darwin": "darwin", "Linux": "linux"}[platform.system()]
    machine = platform.machine().lower()
    arch = {"amd64": "x64", "x86_64": "x64", "arm64": "arm64", "aarch64": "arm64",
            "x86": "x86", "i386": "x86", "i686": "x86"}.get(machine, machine)
    (root / "artifacts").mkdir(exist_ok=True)
    output = Path(tempfile.mkdtemp(prefix="python-desktop-", dir=root / "artifacts"))
    base = f"rotorflight-updater-{version}-{platform_name}-{arch}"
    name = "rotorflight-updater"
    args = [sys.executable, "-m", "PyInstaller", "--onefile", "--noupx", "--clean",
            "--name", name, "--distpath", str(output), "--workpath", str(output / "build"),
            "--specpath", str(output), "--add-data", f"{metadata}:dist"]
    if options.bundle_packages:
        catalogue = json.loads(metadata.read_text(encoding="utf-8"))
        for release in catalogue["releases"]:
            path = root / "dist" / release["file"]
            if not path.is_file() or path.stat().st_size != release["size"] or hashlib.sha256(path.read_bytes()).hexdigest() != release["sha256"]:
                raise SystemExit(f"Run npm run catalog:sync first; missing or changed ZIP: {path.name}")
        args += ["--add-data", f"{root / 'dist' / 'packages'}:dist/packages"]
    if platform_name == "win32":
        args += ["--windowed"]
    args.append(str(root / "standalone" / "app.py"))
    subprocess.run(args, cwd=root, check=True)
    executable = output / (name + (".exe" if platform_name == "win32" else ""))
    archive = output / (base + ".zip")
    with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as bundle:
        bundle.write(executable, executable.name)
        bundle.write(root / "LICENSE", "LICENSE")
    with zipfile.ZipFile(archive) as bundle:
        if bundle.testzip() is not None:
            raise RuntimeError("Distribution archive failed CRC verification.")
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    archive.with_suffix(".sha256").write_text(f"{digest}  {archive.name}\n", encoding="ascii")
    print(f"EXE: {executable} ({executable.stat().st_size} bytes)")
    print(f"ZIP: {archive} ({archive.stat().st_size} bytes)")
    print(f"SHA256: {digest}")


if __name__ == "__main__":
    main()
