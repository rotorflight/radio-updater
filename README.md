# Rotorflight Radio Updater

One installer and updater for the Rotorflight software that lives on a radio's SD card. It puts a package on a radio's card for the first time, brings an installed one up to date, and finishes or repairs an install that was interrupted. It covers:

- RFSuite for EdgeTX
- Rotorflight Lua Scripts for EdgeTX
- RFSuite for Ethos

It comes in two forms that share one package layout and one install sequence:

- a **web page** that installs a release straight onto the card, with nothing to install on the computer. Writing to the card needs a Chromium-based browser (Chrome, Edge, Opera and the like), as EdgeTX Buddy and the Rotorflight Configurator's web version do; in Firefox and Safari the page checks a release and downloads the verified ZIP to unpack by hand;
- a **portable desktop app** (Python, a single folder to unzip) for computers or radios where the browser cannot reach the card.

Both are built to take releases only from the three official repositories, to check each download against its published SHA-256 before anything is written to the card, and to leave the pilot's own data on the card (models, preferences, logs) in place.

This repository is new; the code follows in pull requests. How to contribute, how versions are numbered and how a release is cut: [CONTRIBUTING.md](CONTRIBUTING.md).

## License

GPL-3.0, see [LICENSE](LICENSE).
