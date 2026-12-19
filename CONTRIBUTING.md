# Contributing

## How changes come in

- `master` is the development branch. Every change reaches it through a pull request; nobody pushes to `master` directly.
- A pull request says what it changes for the pilot and how it was tested, and names the issue it closes where there is one.
- Code, comments, commit messages and documentation are written in English. Text the pilot reads is meant to go through translation files; they do not exist yet, so for now it is written in English in the code.
- The checks in `.github/workflows/` must pass before a merge.
- Nothing private goes into the repository: no tokens, no host names or paths of your own machine, no personal data.

## Versions

The updater is numbered `MAJOR.MINOR.PATCH` ([Semantic Versioning](https://semver.org/)):

- **PATCH** -- a fix that changes nothing a pilot has to learn.
- **MINOR** -- something new: a package, a radio, a platform, a step.
- **MAJOR** -- a change that makes an older card layout or an older install unusable without a step by the pilot.

Numbering starts at `0.1.0`. While the updater is below `1.0.0`, a MINOR step may also carry such a change; its release note says so.

Not built yet: the version check, the version shown with its commit, and the release workflow described here. Until they exist, a release is cut by hand along these rules.

- **One place holds the version:** `version` in `package.json`. The web page and the desktop app read it from there at build time, and a check fails when anything else names a different one.
- **A release is a tag on `master`:** `release/X.Y.Z`, as for the other Rotorflight updaters. The tag's workflow builds the web page and the desktop packages from that commit and publishes them as a GitHub release.
- **A release candidate** is `release/X.Y.Z-rc.N`, published as a pre-release. A new candidate for the same version raises `N`; the final release drops the suffix.
- **Between releases** the web page is deployed from `master`. It shows the version followed by the commit (for example `0.1.0+3f9a1c2`), so a report always names exactly what was used.

## Release notes (`release-notes/`)

- A pull request that changes what the updater does adds **one file** under `release-notes/`: `release-notes/<short-name>.<feature|fix|build>.md`, holding one list item written as it should read in `Releases.md`. It names no version and no pull request number; both are added when the release is cut.
- A pull request that needs no release note says so in a line of its own in its description: `Release notes: none -- <why>`.
- At release time the notes are collected into `Releases.md` under the new version and the files are removed, in the same commit that sets the version.

## Cutting a release

1. A pull request sets `version` in `package.json` and collects the release notes into `Releases.md`.
2. After it is merged, the commit on `master` is tagged `release/X.Y.Z` (or `release/X.Y.Z-rc.N`).
3. The release workflow builds and publishes. The release text is the version's section of `Releases.md`.
