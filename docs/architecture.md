# Central updater implementation

## Web and desktop

The site is static HTML, CSS and TypeScript compiled to ES modules. No user account, tracking, server proxy or package archive in Git is required. The browser card store uses the File System Access API.

The standalone implementation is Python. Tkinter supplies the desktop interface and native folder chooser. The standard library provides GitHub requests, ZIP decoding, SHA-256, native filesystem access and JSON journal handling. The package builder embeds the reviewed catalogue generated from the TypeScript package policies; both implementations use the same ownership records and journal format. The Python installer verifies the selected root, path components, links and volume identity, stages and verifies every file, removes obsolete owned files only after marking the transaction applying, and restores package entry files last. A separate native process lock limits concurrent Python instances.

Normal desktop downloads resolve official metadata directly. A configured HTTPS catalogue is a secondary source; a bundled metadata catalogue permits local verified ZIPs offline. The optional complete offline build embeds the verified packages. The Web application retains its original TypeScript implementation and browser-specific features.

## Catalogue and package layouts

The three package policies in `src/policies.ts` list the only permitted roots, exact entry files and protected data. The generated catalogue includes those reviewed package-policy records, and the application compares them with its compiled policies before accepting releases. The catalogue generator (`tools/catalog.mjs`) selects official release assets by exact repository, tag and asset name. It retains up to two releases, one candidate and one snapshot per package where available, including published locales. Each ZIP is checked against its GitHub asset digest when available, decompressed, layout-validated and hashed before publishing. The static distribution contains the ZIPs and generated catalogue, with a 900 MiB aggregate package limit. The downloader checks the publication hash and independently queries the official GitHub asset digest when available. If GitHub cannot be reached, the UI explicitly reports catalogue-only verification.

The EdgeTX suite core layout is verified from the actual archive; the three historical core paths are cleaned only within the package's ownership. RF2 settings and both suite user data paths are always excluded from copying and pruning. Sounds and templates merge only their listed package content so unrelated files in shared folders survive. Ethos flat ZIPs and supported nested package roots map to scripts/rfsuite, and the Ethos manifest, when present, is checked for its recognised package identity and layout.

The parser accepts stored and deflated standard ZIP entries with bounded input and expansion, matching local/central records and CRC32. It refuses traversal, invalid FAT filenames, case collisions, symlinks, encrypted or unsupported archive formats, mixed package layouts and content outside policy. ZIP authenticity ultimately depends on the reviewed release catalogue and trusted release publisher.

## Standalone development packages

The Python standalone resolves a public branch to its displayed immutable Git commit, downloads its source archive and uses built-in reviewed transformations. It does not execute build scripts from a downloaded source tree. The generated ZIP carries development provenance and a derived SHA-256, and is verified by the native installer before any card write. Historical RF1 and early RF2 layouts use narrowly reviewed native-only policies; RF1 lives alongside RF2. Locale compilation, source-derived audio resources, version identity and built-in theme index follow the source layout. Native recovery can regenerate the original exact commit and rejects different ZIP digests. Source branches with unresolved Ethos translation markers show explicit warnings. See docs/development-builds.md.
## Transaction

All modifications take place on a recognised radio-card root. The current package transaction is stored in `RFUPDATE/transaction.json`, with its verified payload retained under `RFUPDATE/staging`.

| Phase | Meaning | Recovery |
|---|---|---|
| staging | Only staging files may have been written | Supply the exact original ZIP, or cancel without changing installed software |
| ready | Full staging verified, old installation still complete | Verify staging and allocation probe, then apply; cancellation is still possible |
| applying | State persisted before any prior entry file or bytecode was removed | Re-verify staging, remove entry files, prune obsolete owned files, copy and verify non-entry files, restore entry files last |
| complete | All installed package files verified | Re-verify the destination and finish removing staging and journal, even if the staged copy was already deleted |

An interruption in the applying phase preserves the state and staged bytes for a no-download resume. If staging is damaged, the user must supply the original digest-matching ZIP. This repairs staging without making the transaction cancellable again. No foreign folder occupying the reserved workspace is silently replaced. The allocation probe writes a file the size of the unpacked package while staging is retained. It is an early failure probe, not proof of physical free space or sufficient FAT cluster allocation. Failed copying waits for active workers to settle and leaves the state for recovery.

The installer checks existing entry types, every destination path for file/directory conflicts, and enumerates owned stale paths before the destructive boundary, so an unreadable old tree leaves the old entry files available. Entry files and their cached bytecode are removed before owned files are changed. All non-entry data is verified before entry files are restored. An interrupted group of entry files can be partially visible to the radio; the operation is not an atomic multi-file swap. Leave the card connected until the final verification and cleanup complete, then eject using the OS. One browser origin uses Web Locks, and the desktop uses a single application instance and operation lock. Other origins and manually concurrent updaters cannot be locked portably.

## Ethos and desktop portability

The Ethos mode button requests the documented device (USB VID 0x0483, PID 0x5750) and sends HID report ID 0 with data 0x81, 0x69, consistent with the official Ethos updater. It requires a device chooser and manual selection of the mounted volume. Manual storage mode remains available. No device is contacted by the tests; they validate a mock report and the real release ZIP installation in an isolated filesystem.

The native desktop folder chooser supports normal OS mount paths. Python/PyInstaller creates a self-contained executable on each target OS. The current workflow builds Windows x64; macOS/Linux builds require native runners and acceptance. The Web Ethos USB storage-mode request remains available; Python native HID switching is pending, and manual radio storage mode works with the native folder chooser. Official signing and distribution are separate release steps. The existing upstream Python updaters remain available during testing.

## Acceptance

Automated tests cover the three archive layouts, filesystem writes, stale entry bytecode, protected data, a failed stage, insufficient allocation, interruption while applying, entry failure, partial cleanup, damaged staging repaired from the original ZIP, unknown card roots, bad archives, the actual browser UI and native desktop adapter. These tests are separate from physical card and radio testing. A release must test real removable media with Chrome and Edge (permissions, timing, FAT allocation, disconnection and recovery), an actual Ethos radio and the intended Android/macOS/Linux paths; the hardware test results are still required. Themes and third-party widgets are out of scope until separate theme repositories have actual published content.
