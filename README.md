# Rotorflight Radio Updater

One installer and updater for the Rotorflight software that lives on a radio's SD card. It puts a package on a radio's card for the first time, brings an installed one up to date, and finishes or repairs an install that was interrupted. It covers:

- RFSuite for EdgeTX
- Rotorflight Lua Scripts for EdgeTX
- RFSuite for Ethos

It comes in two forms that share one package layout and one install sequence:

- a **web page** that installs a release straight onto the card, with nothing to install on the computer. Writing to the card needs a Chromium-based browser (Chrome, Edge, Opera and the like), as EdgeTX Buddy and the Rotorflight Configurator's web version do; in Firefox and Safari the page checks a release and downloads the verified ZIP to unpack by hand;
- a **portable desktop app** (Python, a single folder to unzip) for computers or radios where the browser cannot reach the card.

Both are built to take releases only from the three official repositories, to check each download against its published SHA-256 before anything is written to the card, and to leave the pilot's own data on the card (models, preferences, logs) in place.

How to contribute, how versions are numbered and how a release is cut: [CONTRIBUTING.md](CONTRIBUTING.md).

## Run the web page locally

Requires Node.js 24 and npm.

```
npm ci
npm run build
npm run catalog:sync
npm run serve:updater
```

Open http://localhost:8125/ in a Chromium-based browser. On a remote host, use HTTPS so the browser allows access to the card. `npm run catalog:sync -- --locale=en` limits the catalogue to English and language-independent files.

## Desktop app

The desktop app uses Python 3.14, Tkinter and the standard library. The portable Windows x64 build bundles its Python interpreter and GUI toolkit through PyInstaller: unzip it and run the executable.

The catalogue is generated with Node.js; PyInstaller is installed in a separate Python environment:

```
npm run build
npm run catalog:metadata
python -m venv .venv
# Activate the environment for this shell.
python -m pip install -r standalone/requirements-build.txt
npm run desktop
npm run package:desktop
```

The app selects the root of a radio's card, finds the official GitHub releases, downloads and checks the selected ZIP, and installs it with the same package layout and journal steps as the web page. Bundled release metadata and the local-ZIP form keep working offline. `npm run package:desktop -- --bundle-packages`, after a full catalogue sync, builds an optional complete offline package. The standard build writes a portable archive and its SHA-256 file to `artifacts/`.

**Master / Branches** in the desktop app lists the official branches, builds the exact commit for a chosen language and installs or exports it. Such a build is marked as built from source, not as an official release.

Windows is the first delivery target. Switching an Ethos radio into USB storage mode from the desktop app, macOS and Linux builds, and a run on a clean system are still open.

## Tests

```
npm run test:central
npm run test:browser -- chrome
npm run test:desktop
```

The tests run on isolated, temporary file systems. Browser tests need a generated catalogue and an installed browser channel. The Python tests cover recovery and the preservation of the pilot's own files. A run on a real radio card is still to be done before the first release.

`docs/architecture.md` describes how a source is chosen, which folders a package owns, the journal steps and how an interrupted install is handled; `docs/development-builds.md` covers the Master / Branches builds.

## License

GPL-3.0, see [LICENSE](LICENSE).
