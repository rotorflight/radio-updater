// Install from a local ZIP: the SHA-256 is optional, the version comes from the package itself.
// The same rule as the desktop app (standalone/test_local_zip.py).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { examineLocalZip, LocalZipError, packageVersion } from "../dist/app/local.js";
import { UNKNOWN_VERSION, validateRelease } from "../dist/app/catalog.js";
import { recognise } from "../dist/app/recognise.js";
import { installPackage } from "../dist/app/transaction.js";
import { edgetxCard, ethosFiles, luaFiles, suiteFiles, zipFiles } from "./fixtures.mjs";

const dist = new URL("../dist/", import.meta.url);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
// A published release of the Lua Scripts as the catalogue would list it, with its ZIP, so these
// checks need no downloaded package.
const publishedBytes = zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "9.8.7"' });
const published = validateRelease({ packageId: "lua-scripts", tag: "release/9.8.7", version: "9.8.7", language: "all", channel: "release",
  asset: "rotorflight-lua-scripts-9.8.7.zip", file: "packages/lua-scripts/rotorflight-lua-scripts-9.8.7.zip",
  size: publishedBytes.length, sha256: digest(publishedBytes) });
// The catalogue is not read: `test:central` runs before any catalogue sync.
const releases = [published];
// Named real releases, read when a catalogue sync has downloaded them (not before `test:central` in CI).
const real = [
  { id: "edgetx-suite", file: "packages/edgetx-suite/rfsuite-radio-install-v0.3.0_en.zip", version: "0.3.0" },
  { id: "lua-scripts", file: "packages/lua-scripts/rotorflight-lua-scripts-2.3.0.zip", version: "2.3.0" },
  { id: "ethos-suite", file: "packages/ethos-suite/rotorflight-lua-ethos-suite-2.3.0-en.zip", version: "2.3.0" }
].filter((entry) => existsSync(new URL(entry.file, dist)));
const refusal = (key) => (error) => error instanceof LocalZipError && error.key === key;

test("the version is read from each package type as on a card", async () => {
  assert.equal(await packageVersion("edgetx-suite", zipFiles({ ...suiteFiles, "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 1" })), "0.3.1");
  assert.equal(await packageVersion("lua-scripts", zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "2.3.0-RC3"' })), "2.3.0-RC3");
  for (const root of ["", "rfsuite/", "scripts/rfsuite/"]) {
    const files = Object.fromEntries(Object.entries(ethosFiles).map(([path, text]) => [root + path, text]));
    files[root + "main.lua"] = 'local version = {major = 2, minor = 3, revision = 1, suffix = "20260908"}';
    assert.equal(await packageVersion("ethos-suite", zipFiles(files)), "2.3.1-20260908", root || "ZIP root");
  }
  // The published Ethos releases name the whole version in the suffix, beside revision 0.
  assert.equal(await packageVersion("ethos-suite", zipFiles({ ...ethosFiles,
    "main.lua": 'version = {major = 2, minor = 3, revision = 0, suffix = "2.3.1-20260908"}' })), "2.3.1-20260908");
});

test("the real releases name their own version", { skip: real.length ? false : "no release ZIP downloaded" }, async () => {
  for (const { id, file, version } of real) assert.equal(await packageVersion(id, new Uint8Array(readFileSync(new URL(file, dist)))), version, file);
});

test("a package that names no readable version gives none", async () => {
  assert.equal(await packageVersion("edgetx-suite", zipFiles({ ...suiteFiles, "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 1" })), null);
  assert.equal(await packageVersion("lua-scripts", zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": "no version" })), null);
  assert.equal(await packageVersion("ethos-suite", zipFiles({ ...ethosFiles, "main.lua": "return {}" })), null);
  assert.equal(await packageVersion("lua-scripts", new TextEncoder().encode("not a zip at all, long enough to be read")), null);
  assert.equal(await packageVersion("lua-scripts", zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "../x"' })), null,
    "a name the record cannot hold is no version");
});

test("an empty SHA-256 and a published release is that release", async () => {
  const found = await examineLocalZip("lua-scripts", "renamed.zip", publishedBytes, "", releases);
  assert.equal(found.check, "official");
  assert.deepEqual(found.release, published);
  assert.equal(found.release.unverified, undefined);
  // With its SHA-256 entered it is that release just the same.
  assert.equal((await examineLocalZip("lua-scripts", "renamed.zip", publishedBytes, published.sha256, releases)).check, "official");
  // The same ZIP chosen as another package is no published release of that one.
  assert.equal((await examineLocalZip("edgetx-suite", "renamed.zip", publishedBytes, "", releases)).check, "unverified");
});

test("an empty SHA-256 and no match is recorded as unverified", async () => {
  const bytes = zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "9.9.9"' });
  const found = await examineLocalZip("lua-scripts", "mine.zip", bytes, "  ", releases);
  assert.equal(found.check, "unverified");
  assert.equal(found.release.unverified, true);
  assert.deepEqual([found.release.channel, found.release.version, found.release.language, found.release.sha256], ["local", "9.9.9", "all", digest(bytes)]);
  // The journal keeps the mark: the installer records the release as it was given.
  const card = await edgetxCard();
  let journal = null;
  const write = card.write.bind(card);
  card.write = async (path, data) => {
    if (path === "RFUPDATE/transaction.json" && !journal) journal = JSON.parse(new TextDecoder().decode(data));
    await write(path, data);
  };
  await installPackage(card, found.release, bytes);
  assert.equal(journal.release.unverified, true);
  assert.equal((await recognise(card)).packages.find((entry) => entry.id === "lua-scripts").version, "9.9.9");
});

test("an entered SHA-256 must match exactly", async () => {
  const bytes = zipFiles(luaFiles);
  await assert.rejects(examineLocalZip("lua-scripts", "mine.zip", bytes, "0".repeat(64), releases), refusal("error.hashMismatch"));
  await assert.rejects(examineLocalZip("lua-scripts", "mine.zip", bytes, "xyz", releases), refusal("error.hashFormat"));
  const found = await examineLocalZip("lua-scripts", "mine.zip", bytes, " " + digest(bytes).toUpperCase() + " ", releases);
  assert.equal(found.check, "checksum");
  assert.equal(found.release.unverified, undefined);
  assert.equal(found.release.version, "1.0.0");
});

test("a SHA-256 copied from GitHub with its sha256: prefix is read as the bare checksum", async () => {
  const bytes = zipFiles(luaFiles);
  for (const entered of ["sha256:" + digest(bytes), " SHA256: " + digest(bytes).toUpperCase(), "sha256:" + digest(bytes).slice(0, 32) + " " + digest(bytes).slice(32)]) {
    assert.equal((await examineLocalZip("lua-scripts", "mine.zip", bytes, entered, releases)).check, "checksum", entered);
  }
  await assert.rejects(examineLocalZip("lua-scripts", "mine.zip", bytes, "sha256:" + "0".repeat(64), releases), refusal("error.hashMismatch"));
  await assert.rejects(examineLocalZip("lua-scripts", "mine.zip", bytes, "sha256:" + digest(bytes).slice(0, 57), releases), refusal("error.hashFormat"));
});

test("an unreadable version is recorded as unknown", async () => {
  const found = await examineLocalZip("ethos-suite", "mine.zip", zipFiles({ ...ethosFiles, "main.lua": "return {}" }), "", releases);
  assert.equal(found.release.version, UNKNOWN_VERSION);
  assert.doesNotThrow(() => validateRelease(found.release));
});

test("the unverified mark and the unknown version belong to local ZIPs only", () => {
  assert.throws(() => validateRelease({ ...published, unverified: true }));
  assert.throws(() => validateRelease({ ...published, version: UNKNOWN_VERSION }));
  assert.throws(() => validateRelease({ ...published, channel: "local", tag: "local", file: "", unverified: false }));
});
