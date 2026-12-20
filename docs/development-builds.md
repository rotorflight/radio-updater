# Standalone development builds

The Python desktop updater installs builds of branches, of open pull requests and of the default branch's last 20 commits. Published Release, RC and Snapshot downloads continue to use GitHub's published SHA-256. The Web application remains release-only.

## Selection and provenance

Open **Master / Branches**, choose one of the three reviewed Rotorflight repositories, select a branch, an open pull request or a recent commit and, where applicable, a locale. The default branch is identified in the official GitHub listing. The complete 40-character commit SHA is resolved and displayed before the source is downloaded from GitHub codeload. A moved branch does not change the selected commit. There is no fallback to cached older commits, and no Git or additional interpreter is required.

The updater treats the exact commit archive as data, reads only reviewed source layouts and builds a deterministic ZIP without executing code from the downloaded repository. It independently verifies the ZIP with the same package path and staged transaction installer used by released packages. The ZIP's SHA-256 is source-derived, not the digest of a publisher-provided release asset. Every development package contains `rotorflight-build.json` with the repository, branch, exact commit, version, locale and builder identity.

A pull request's head commit is fetched through the official repository, which serves every pull request head, also one from a fork; such a pull request is marked as not reviewed in the list, and the confirmation says so before anything is built.

## Packaging per repository

- **EdgeTX Suite:** stage the recognised core path, tool entry, widgets, functions and templates; retain the pilot's existing user data. The fixed, reviewed translation precompiler/resolver from official EdgeTX Suite commit `d95e32f85103262f1daecca94bd1e0ef15f063b1` is embedded in `standalone/development_i18n.py` and operates on text. Generate the built-in theme index and content-based `build.txt` identity, and stage the appropriate source-era sound pack layout. Current branches carry the selected locale's pack; older builds that shipped both use both.
- **Lua Scripts:** copy the actual source card layout, retain settings, and stamp the current or historical RF2 version field when present. RF1 uses its own reviewed `SCRIPTS/RF` namespace, two legacy function entries, one tool entry and four exact shared sound files. It does not remove a coexisting RF2 installation. Early RF2 layouts use `SCRIPTS/RF2/ui.lua` as their required version-bearing file. The source branch's Lua is preserved without release minification, matching the original updater's source mode.
- **Ethos Suite:** modern `src/rfsuite` trees resolve locale JSON, select or fall back to the English audio pack, stamp the runtime version/build-info and generate a flat installer-compatible manifest. Historical `scripts/rfsuite` uses the shipped runtime language data/audio and is offered with `all` locales. The original Ethos translator retains unresolved markers. The two older 2.3 branches currently contain 383 unresolved keys (400 occurrences), also present in the official 2.3.0 release ZIP. The UI shows a warning and requires explicit confirmation before installing or exporting such a package. EdgeTX missing keys and unsupported transformations stop packaging.

The existing `RFUPDATE/transaction.json` stores development provenance with the local ZIP digest. A staging interruption can rebuild the original exact commit with the same builder, or accept the original exported ZIP; the digest must match before any further application. Applying-phase recovery keeps using staged files. Legacy native policy variants are confined to the reviewed RF1 or early RF2 layouts; a legacy-source transaction should be completed in the standalone updater.

## Verification and release parity

Official branch inventory checked on 2026-12-19: EdgeTX Suite 2, Lua Scripts 6, Ethos Suite 5. All 13 exact commits and all 48 advertised source/locale combinations were built and layout-verified; each branch was installed on its own disposable native directory with protected data and journal cleanup verified. The historical Ethos branches with incomplete translations retain their explicit warning. No physical SD card was written.

Compared generated packages to released archives at the same commit: EdgeTX snapshot/0.3.0 (`46f74660cfe6`), Lua Scripts release/2.3.0.1 (`aac4394d9128`), Ethos Suite release/2.3.0 (`a36a0c4ef7c7`). Differences expected for development packages are added provenance, deterministic ordering, development version stamps and unminified source where the released Lua Scripts are minified. The Ethos 2.3.0 official and source-built packages both retain 400 unresolved translation markers. Release manifest notes are not copied into a development ZIP.

Anonymous GitHub Actions artifact download for the exact EdgeTX Master build returned HTTP 401 during the earlier comparison. This version therefore supports the public exact-commit source route rather than assuming authenticated CI access. A future official artifact route can be added if authenticated artifacts or public branch ZIPs become available. Arbitrary commits and PRs outside the selected upstream branches are not exposed.

Native device acceptance, clean operating system testing, macOS/Linux builds and separately distributed themes remain release prerequisites or deferred work. Source and package formats not recognised by the reviewed policy fail before card writes.
