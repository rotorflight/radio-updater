# Rotorflight Radio Updater

One installer and updater for the Rotorflight software that lives on a radio's SD card. It puts a package on a radio's card for the first time, brings an installed one up to date, and finishes or repairs an install that was interrupted. It covers:

- RFSuite for EdgeTX
- Rotorflight Lua Scripts for EdgeTX
- RFSuite for Ethos

It comes in two forms that share one package layout and one install sequence:

- a **web page** that installs a release straight onto the card, with nothing to install on the computer. Writing to the card needs a Chromium-based browser (Chrome, Edge, Opera and the like), as EdgeTX Buddy and the Rotorflight Configurator's web version do; in Firefox and Safari the page checks a release and downloads the verified ZIP to unpack by hand;
- a **portable desktop app** for Windows, macOS and Linux (Python, one archive to unzip) for computers or radios where the browser cannot reach the card.

Both take releases only from the three official repositories and check each download's SHA-256 before anything is written to the card: against the digest GitHub publishes for the file where there is one, otherwise against the digest the catalogue recorded when it fetched and checked the file. A local ZIP is checked the same way. Its package is recognised from the ZIP itself: a published release of any package is that release, any other ZIP is the one package whose required files it holds (the desktop app also recognises a development build it exported itself by the provenance file inside, even an older one such as a 1.x Lua Scripts build that lacks today's required files; the web page cannot build such ZIPs and calls one unknown); a ZIP of the other radio system names the tab it belongs to, and one that is no known package, or matches more than one, is refused before anything is asked. It is checked against the SHA-256 the pilot enters, which must then match exactly, or, with the field left empty, against the published releases, in which case it counts as that release. A local ZIP that matches neither is installed only after a warning and an explicit confirmation, and is recorded as unverified. Its version is read from the package itself, as on the card, and the whole package is installed as it is. Folders a package owns are replaced as a whole, so keep your own files in the user folders the packages keep for them; models, preferences and logs are left in place.

Both look alike, after the Rotorflight Configurator, and offer the same steps. The page shows in its card panel what the browser in use can do (writing to the card, the Ethos storage switch, opening offline, installing as an app). Chrome on an Android tablet offers the folder picker too: the page reaches the chosen folder through Android's storage access, which writes much more slowly than a computer (tried on an Android 16 tablet emulator with Chrome 133 and a folder on the device; a radio over USB-OTG has not been tried yet). The Ethos switch is not available there (no USB HID on Android). They are in English and German: they start in the language of the browser or the computer and can be switched in the header; the choice is kept. Test versions (release candidates and snapshots) appear only after ticking **Include test versions**. The web page can be installed as an app and opens offline with the last catalogue it loaded.

How to contribute, how versions are numbered and how a release is cut: [CONTRIBUTING.md](CONTRIBUTING.md).

## Run the web page locally

Requires Node.js 24 and npm.

```
npm ci
npm run build
npm run catalog:sync
npm run serve:updater
```

Open http://localhost:8125/ in a Chromium-based browser. On this computer, `http://localhost` counts as a secure page, so the browser allows access to the card without HTTPS. To test from another device, the page must be served over HTTPS; the local server does not do that yet. `npm run catalog:sync -- --locale=en` limits the catalogue to English and language-independent files.

## Desktop app

The desktop app uses Python 3.14 and Tkinter, plus three packages from `standalone/requirements.txt`: `truststore` (HTTPS is checked against the operating system's certificate store, so certificates the computer trusts work and nothing bundled goes stale), `hidapi` and `pyserial` (switching an Ethos radio into USB storage mode). Each portable build bundles its Python interpreter, GUI toolkit and these packages through PyInstaller:

- **Windows** (x64): unzip and run `rotorflight-updater-<version>.exe`.
- **macOS** (Apple silicon and Intel builds): unzip and open `rotorflight-updater-<version>.app`. The app is not signed with a Developer ID or notarized yet, so macOS refuses it the first time; allow it under System Settings > Privacy & Security > Open Anyway.
- **Linux** (x64, built on Ubuntu 22.04, so it needs glibc 2.35 or newer): unzip and run `./rotorflight-updater-<version>`.

`<version>` is the release's version; a snapshot's also names its commit, so `rotorflight-updater-0.1.4-snapshot-6a8ee29-windows-x64.zip` holds `rotorflight-updater-0.1.4-snapshot-6a8ee29.exe`.

The app's title bar shows its version, as the web page's footer does.

The catalogue is generated with Node.js; PyInstaller is installed in a separate Python environment:

```
npm ci
npm run build
npm run catalog:metadata
python -m venv .venv
# Activate the environment for this shell.
python -m pip install -r standalone/requirements-build.txt
npm run desktop
npm run package:desktop
```

The app selects the root of a radio's card, finds the official GitHub releases, downloads and checks the selected ZIP, and installs it with the same package layout and journal steps as the web page. Bundled release metadata and the local-ZIP form keep working offline. `npm run package:desktop -- --bundle-packages`, after a full catalogue sync, builds an optional complete offline package. The standard build writes a portable archive and its SHA-256 file to `artifacts/`; `-- --self-test` then starts the packaged app once on a temporary card to check that it runs.

The desktop app looks for radio cards on the computer by itself (drive letters on Windows, `/Volumes` on macOS, two folder levels below `/media`, `/run/media`, `/mnt` and `/mnt/chromeos/removable` on Linux, network shares skipped) and lists only folders it recognises as an EdgeTX or Ethos card; **Choose radio card** picks any other folder. **Switch Ethos to storage mode** asks a connected Ethos radio to show its card, waits up to 60 seconds for it, asks once more if the radio is still in debug mode, and then selects the drive the Ethos updater installs to: the SD card (`sdcard.cpuid`), else the internal storage (`radio.cpuid`), else the flash storage (`flash.cpuid`), the first with a `scripts` folder. When an EdgeTX radio is connected as a joystick, or an Ethos radio in its debug mode, and no card shows, the app says what to choose on the radio. The page and the app name EdgeTX's bootloader drive (`EDGETX_UF2`) and an Ethos drive without a `scripts` folder; the desktop app also names it when the pilot picks another drive of the radio than that rule gives. On Linux the user needs access to the radio's USB HID device (0483:5750), usually through a udev rule. At start the app checks once whether a newer updater is published (a snapshot build also looks for a newer snapshot) and shows a link to it; development builds do not check. `--check-tls` reports whether HTTPS works with the system's certificates.

**Master / Branches** in the desktop app lists the official branches, the open pull requests (those from a fork are marked as not reviewed) and the last 20 commits of the default branch, builds the exact commit for a chosen language and installs or exports it. Such a build is marked as built from source, not as an official release.

The macOS and Linux builds are built and self-tested by the CI but have not yet been used on a real card, and the Ethos switch and the card search have not yet been tried with a real radio. A signed macOS build and a run on a clean system are still open.

## Tests

```
npm run test:central
npm run test:browser -- chrome
npm run test:desktop
```

The tests run on isolated, temporary file systems. Browser tests need a generated catalogue and an installed browser channel. The Python tests cover recovery and the preservation of the pilot's own files. `test/selection-cases.json` holds the cases the web page and the desktop app both have to pass for what a package row offers and preselects. A run on a real radio card is still to be done before the first release.

`docs/architecture.md` describes how a source is chosen, which folders a package owns, the journal steps and how an interrupted install is handled; `docs/development-builds.md` covers the Master / Branches builds.

## License

GPL-3.0, see [LICENSE](LICENSE).
