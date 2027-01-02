import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserCardStore, setRetryPauses } from "../dist/app/browser-store.js";
import { recognise } from "../dist/app/recognise.js";
import { UpdaterService } from "../dist/app/service.js";
import { Cancelled } from "../dist/app/store.js";
import { installPackage } from "../dist/app/transaction.js";
import { countingCard, countingRoot, fieldCardFiles, fieldEthosFiles, localRelease, zipFiles } from "./fixtures.mjs";

// How many calls a recognition and an installation make to the card. On a radio's USB storage, and
// through Android's storage access above all, each call costs (a tester's run on an Android tablet:
// opening SCRIPTS took 11 s each time, a lookup of SCRIPTS as a file 100 s before it failed with
// TypeMismatchError, a listing of the card root 14 ms). The numbers before are those of 0.1.5 on the
// same cards, measured with these fixtures; the tests hold the new numbers, never a timing.

const fieldSuite = Object.fromEntries(Object.entries(fieldCardFiles).filter(([path]) =>
  /^(WIDGETS\/rfsuite|SOUNDS\/rf\/|TEMPLATES\/5\.Rotorflight\/|SCRIPTS\/RFSUITE\/core\/|SCRIPTS\/TOOLS\/rfsuite\.lua$|SCRIPTS\/FUNCTIONS\/rfsbg\.lua$)/.test(path)));

test("an EdgeTX card is recognised from three listings and seven reads (0.1.5: 27 calls), with no Ethos marker probed", async () => {
  const card = await countingCard(fieldCardFiles);
  const info = await recognise(card);
  assert.equal(info.system, "EdgeTX");
  assert.equal(info.board, "tx15");
  assert.equal(info.firmware, "2.12.6");
  assert.deepEqual(info.packages, [
    { id: "edgetx-suite", layout: "SCRIPTS/RFSUITE/core", version: "0.3.1", language: "en", build: "059fe7cd" },
    { id: "lua-scripts", version: "2.3.0", language: "all", build: null }]);
  assert.deepEqual(info.leftovers, []);
  assert.equal(info.storage, null);
  assert.deepEqual(card.calls, { kind: 0, list: 3, read: 7, size: 0 });
});

test("whatever keeps the theme contract from being read, the card is recognised as without it", async () => {
  for (const [files, path] of [[fieldCardFiles, "SCRIPTS/RFSUITE/core/widgets/dashboard/theme_api.lua"], [fieldEthosFiles, "scripts/rfsuite/widgets/dashboard/theme_contract.lua"]]) {
    const named = await recognise(await countingCard({ ...files, [path]: "local CONTRACT = 2\n" })), without = await recognise(await countingCard(files));
    assert.deepEqual([named.packages[0].contract, without.packages[0].contract], [2, undefined]);
    for (const lookup of [false, true]) {
      const card = await countingCard({ ...files, [path]: "local CONTRACT = 2\n" }), read = card.read.bind(card), kind = card.kind.bind(card), fails = (name) => { if (name === path) throw new DOMException("not readable", "NotReadableError"); };
      card.read = async (name) => { fails(name); return read(name); };
      if (lookup) card.kind = async (name, ...rest) => { fails(name); return kind(name, ...rest); };
      assert.deepEqual(await recognise(card), without);
    }
  }
});

test("an Ethos card is recognised from three listings and two reads (0.1.5: 19 calls)", async () => {
  const card = await countingCard(fieldEthosFiles);
  const info = await recognise(card);
  assert.equal(info.system, "Ethos");
  assert.equal(info.storage, "sdcard");
  assert.deepEqual(info.packages, [{ id: "ethos-suite", layout: "scripts/rfsuite", version: "2.3.0", language: "en", build: null }]);
  assert.deepEqual(card.calls, { kind: 0, list: 3, read: 2, size: 0 });
});

test("Lua Scripts up to 2.2.0 name their version in ui.lua: one more read, on such a card only", async () => {
  const { "SCRIPTS/RF2/rf2.lua": _named, ...rest } = fieldCardFiles;
  for (const [files, version, read] of [
    [{ "SCRIPTS/RF2/rf2.lua": 'luaVersion = "2.2.1"', "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.2.0"' }, "2.2.1", 7],
    [{ "SCRIPTS/RF2/rf2.lua": "rf2 = {}", "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.2.0"' }, "2.2.0", 8],
    [{ "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.0 - 240229"' }, "2.0 - 240229", 8], // 2.0.0 had no rf2.lua
    [{ "SCRIPTS/RF2/rf2.lua": "", "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.2.0"' }, "2.2.0", 8], // empty is not unreadable
    [{ "SCRIPTS/RF2/rf2.lua": "rf2 = {}" }, null, 8]
  ]) {
    const card = await countingCard({ ...rest, ...files });
    const info = await recognise(card);
    assert.deepEqual(info.packages.find((entry) => entry.id === "lua-scripts"), { id: "lua-scripts", version, language: "all", build: null });
    assert.deepEqual(info.leftovers, []);
    assert.deepEqual(card.calls, { kind: 0, list: 3, read, size: 0 });
  }
  const card = await countingCard({ ...rest, "SCRIPTS/RF2/settings.lua": "pilot" });
  const info = await recognise(card);
  assert.equal(info.packages.some((entry) => entry.id === "lua-scripts"), false);
  assert.deepEqual(info.leftovers, ["SCRIPTS/RF2"], "a folder without either file is no installation");
});

test("Ethos 2.1 names its version as config.Version, read from the same file", async () => {
  const card = await countingCard({ ...fieldEthosFiles, "scripts/rfsuite/main.lua": 'config.Version = "2.1.0-RC2"   -- version number' });
  assert.equal((await recognise(card)).packages[0].version, "2.1.0-RC2");
  assert.deepEqual(card.calls, { kind: 0, list: 3, read: 2, size: 0 });
});

// What describes a package must not stop the recognition: after it comes the search for an unfinished
// installation. A file that is there and cannot be read still says that the package is there; a folder
// of that name says nothing.
const { "SCRIPTS/RF2/rf2.lua": _named, ...withoutScripts } = fieldCardFiles;
const described = [
  // [files, path, what the card is taken for when it cannot be read, and when it is a folder]: package, version, language, build
  [{ ...fieldCardFiles, "SCRIPTS/RF2/rf2.lua": "rf2 = {}", "SCRIPTS/RF2/ui.lua": "ui" }, "SCRIPTS/RF2/ui.lua", ["lua-scripts", null, "all", null], ["lua-scripts", null, "all", null]],
  // Without an rf2.lua only a ui.lua that names a version is an installed package.
  [{ ...withoutScripts, "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.0"' }, "SCRIPTS/RF2/ui.lua", null, null, "lua-scripts"],
  [fieldCardFiles, "SCRIPTS/RF2/rf2.lua", ["lua-scripts", null, "all", null], null],
  [{ ...fieldCardFiles, "SCRIPTS/RF2/ui.lua": 'local LUA_VERSION = "2.2.0"' }, "SCRIPTS/RF2/rf2.lua", ["lua-scripts", null, "all", null], ["lua-scripts", "2.2.0", "all", null]],
  [fieldCardFiles, "SCRIPTS/RFSUITE/core/lib/version.lua", ["edgetx-suite", null, "en", "059fe7cd"], null],
  [fieldCardFiles, "SCRIPTS/RFSUITE/core/build.txt", ["edgetx-suite", "0.3.1", "en", null, "uncertain"], ["edgetx-suite", "0.3.1", "en", null]],
  [fieldCardFiles, "SCRIPTS/RFSUITE/core/lib/system_locale.lua", ["edgetx-suite", "0.3.1", null, "059fe7cd", "uncertain"], ["edgetx-suite", "0.3.1", null, "059fe7cd"]],
  [fieldCardFiles, "SCRIPTS/TOOLS/rfsuite.lua", ["edgetx-suite", "0.3.1", "en", "059fe7cd"], ["edgetx-suite", "0.3.1", "en", "059fe7cd"]],
  [fieldEthosFiles, "scripts/rfsuite/main.lua", ["ethos-suite", null, "en", null], null]
];
const leftover = { "lua-scripts": "SCRIPTS/RF2", "edgetx-suite": "SCRIPTS/RFSUITE/core", "ethos-suite": "scripts/rfsuite" };
const taken = (info, id) => { const found = info.packages.find((entry) => entry.id === id); return found ? [found.id, found.version, found.language, found.build, ...(found.uncertain ? ["uncertain"] : [])] : null; };

for (const [files, path, unreadable, folder, id = unreadable[0]] of described) test("recognition goes on without " + path + (files["SCRIPTS/RF2/ui.lua"] && files["SCRIPTS/RF2/rf2.lua"] ? " beside the other version file" : ""), async () => {
  const card = await countingCard(files), plain = card.read.bind(card), lookup = card.kind.bind(card);
  card.read = async (name) => { if (name === path) throw new DOMException("not readable", "NotReadableError"); return plain(name); };
  assert.deepEqual(taken(await recognise(card), id), unreadable, "there, but not readable");
  // The card is pulled out during that read: from then on nothing is found on it, or no lookup works.
  for (const lost of [() => null, () => { throw new DOMException("gone", "NotReadableError"); }]) {
    let gone = false;
    card.read = async (name) => { if (name === path) { gone = true; throw new DOMException("gone", "NotReadableError"); } return gone ? lost() : plain(name); };
    card.kind = async (name) => gone ? lost() : lookup(name);
    await assert.rejects(recognise(card), { name: "NotReadableError" });
  }
  card.kind = lookup;
  card.read = async (name) => { if (name === path) throw new Cancelled("Checking the card", false); return plain(name); };
  await assert.rejects(recognise(card), Cancelled, "Cancel stops there");
  // A folder of that name, through the browser's own store.
  const { [path]: _file, ...others } = files;
  const info = await recognise(new BrowserCardStore(countingRoot({ ...others, [path + "/own.txt"]: "the pilot's" }).root));
  assert.deepEqual(taken(info, id), folder, "a folder of that name");
  if (!folder) assert(info.leftovers.includes(leftover[id]), "named as left over, not as installed");
});

test("whether a file is still there is asked of the card, not of the listing made before", async () => {
  const entry = "SCRIPTS/TOOLS/rfsuite.lua", { "RADIO/radio.yml": _radio, [entry]: text, ...others } = fieldCardFiles;
  const read = async (files, pulled) => {
    let tools;
    const { root } = countingRoot(files, { onRead: (name) => {
      if (name !== "rfsuite.lua") return;
      if (pulled) void tools.removeEntry(name);
      throw new DOMException("not readable", "NotReadableError");
    } });
    tools = await (await root.getDirectoryHandle("SCRIPTS")).getDirectoryHandle("TOOLS");
    return recognise(new BrowserCardStore(root));
  };
  // A card known by its folders alone, without RADIO/radio.yml: the entry cannot be read, the rest is.
  assert.deepEqual(taken(await read({ ...others, [entry]: text }, false), "edgetx-suite"), ["edgetx-suite", "0.3.1", "en", "059fe7cd"]);
  await assert.rejects(read({ ...others, [entry]: text }, true), { name: "NotReadableError" });
  // A folder of that name, on a card that is lost when it is asked for.
  const card = await countingCard({ ...fieldCardFiles, [entry]: "listed as a folder" }), list = card.list.bind(card), plain = card.read.bind(card);
  let gone = false;
  card.list = async (path) => (await list(path)).map((found) => path === "SCRIPTS/TOOLS" && found.name === "rfsuite.lua" ? { ...found, kind: "directory" } : found);
  card.read = async (path) => { if (path === entry) { gone = true; throw new DOMException("gone", "NotReadableError"); } return gone ? null : plain(path); };
  card.kind = async () => null;
  await assert.rejects(recognise(card), { name: "NotReadableError" });
});

test("the desktop app's build record alone is no installed package", async () => {
  const { packages, leftovers } = await recognise(await countingCard({ "RADIO/radio.yml": "board: tx15\n", "SCRIPTS/RF2/rotorflight-build.json": "{}" }));
  assert.deepEqual([packages, leftovers], [[], ["SCRIPTS/RF2"]]);
  const ethos = await recognise(await countingCard({ "sdcard.cpuid": "", "scripts/rfsuite/rotorflight-build.json": "{}" }));
  assert.deepEqual([ethos.packages, ethos.leftovers], [[], ["scripts/rfsuite"]]);
});

test("a ui.lua that names no version is no installed package without an rf2.lua", async () => {
  const info = await recognise(await countingCard({ ...withoutScripts, "SCRIPTS/RF2/ui.lua": "-- the pilot's own" }));
  assert.equal(taken(info, "lua-scripts"), null);
  assert.deepEqual(info.leftovers, ["SCRIPTS/RF2"]);
});

test("with two suites on the card and an entry that cannot be read, which one runs is uncertain", async () => {
  const entry = "SCRIPTS/TOOLS/rfsuite.lua";
  const card = await countingCard({ ...fieldCardFiles, "SCRIPTS/TOOLS/rfsuite-core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1\n" }), plain = card.read.bind(card);
  assert.deepEqual(taken(await recognise(card), "edgetx-suite"), ["edgetx-suite", "0.3.1", "en", "059fe7cd"]);
  card.read = async (name) => { if (name === entry) throw new DOMException("not readable", "NotReadableError"); return plain(name); };
  assert.deepEqual(taken(await recognise(card), "edgetx-suite"), ["edgetx-suite", "0.3.1", "en", "059fe7cd", "uncertain"]);
});

// The folders below audio/ of the published packages: English ones hold en, the others en and their own;
// 2.2.0 was one package with six. The cases of standalone/test_card_calls.py.
for (const [folders, language] of [["en", "en"], ["de", "de"], ["de en", "de"], ["en pt-br", "pt-br"], ["de fr", null], ["de en fr", null], ["", null]])
  test("an Ethos suite with " + (folders ? "audio/" + folders.replaceAll(" ", " and audio/") : "no language folder") + (language ? " is in " + language : " names no language"), async () => {
    const { "scripts/rfsuite/audio/en/beep.wav": _beep, ...others } = fieldEthosFiles;
    const audio = Object.fromEntries(folders.split(" ").filter(Boolean).map((name) => ["scripts/rfsuite/audio/" + name + "/beep.wav", "beep"]));
    const info = await recognise(await countingCard({ ...others, "scripts/rfsuite/audio/alarm.wav": "alarm", ...audio }));
    assert.deepEqual(taken(info, "ethos-suite"), ["ethos-suite", "2.3.0", language, null]);
  });

test("an Ethos suite installed in another language leaves no folder of the one before", async () => {
  const card = await countingCard(Object.fromEntries(Object.entries(fieldEthosFiles).filter(([path]) => !path.startsWith("scripts/rfsuite"))));
  for (const [languages, language] of [[["en", "de"], "de"], [["en", "fr"], "fr"], [["en"], "en"]]) {
    const zip = zipFiles({ "main.lua": fieldEthosFiles["scripts/rfsuite/main.lua"], ...Object.fromEntries(languages.map((name) => ["audio/" + name + "/beep.wav", "beep " + name])) });
    await installPackage(card, localRelease("ethos-suite", zip, "2.3.0", language), zip);
    assert.deepEqual(taken(await recognise(card), "ethos-suite"), ["ethos-suite", "2.3.0", language, null]);
    assert.deepEqual((await card.list("scripts/rfsuite/audio")).map((entry) => entry.name).sort(), languages.toSorted());
  }
});

test("an Ethos suite whose audio folder cannot be listed has an uncertain language", async () => {
  const card = await countingCard(fieldEthosFiles), plain = card.list.bind(card);
  card.list = async (path) => { if (path === "scripts/rfsuite/audio") throw new DOMException("not readable", "NotReadableError"); return plain(path); };
  assert.deepEqual(taken(await recognise(card), "ethos-suite"), ["ethos-suite", "2.3.0", null, null, "uncertain"]);
});

test("an Ethos suite whose audio folder is a file names no language", async () => {
  const { "scripts/rfsuite/audio/en/beep.wav": _beep, ...others } = fieldEthosFiles;
  const info = await recognise(new BrowserCardStore(countingRoot({ ...others, "scripts/rfsuite/audio": "a file" }).root));
  assert.deepEqual(taken(info, "ethos-suite"), ["ethos-suite", "2.3.0", null, null]);
});

test("an unfinished installation is found on a card whose ui.lua cannot be read", async () => {
  const { root } = countingRoot({ ...fieldCardFiles, "SCRIPTS/RF2/rf2.lua": "rf2 = {}", "SCRIPTS/RF2/ui.lua/kept.txt": "a folder where a file is expected" });
  const zip = zipFiles(fieldSuite), stop = new Error("interrupted");
  await assert.rejects(installPackage(new BrowserCardStore(root), localRelease("edgetx-suite", zip, "0.3.1"), zip,
    ({ journal }) => { if (journal === "staging") throw stop; }), stop);
  const before = globalThis.window;
  globalThis.window = { showDirectoryPicker: async () => root };
  try {
    const session = await new UpdaterService().select();
    assert.equal(session.pending?.phase, "staging");
    assert.equal(session.card.packages.find((entry) => entry.id === "lua-scripts").version, null);
  } finally { if (before === undefined) delete globalThis.window; else globalThis.window = before; }
});

test("a suite with a fourth number or a candidate is read as such from the card, with no more reads", async () => {
  const lines = "M.MAJOR = 2\nM.MINOR = 4\nM.PATCH = 0\n", commit = "0123456789ab", hash = "0123456789abcdef";
  for (const [more, build, version] of [
    ["M.SUITE_PATCH = 1\nM.RC = 0\n", hash + "-2.4.0.1", "2.4.0.1"],
    ["M.SUITE_PATCH = 0\nM.RC = 1\n", hash + "-2.4.0-RC1", "2.4.0-RC1"],
    ["M.SUITE_PATCH = 1\nM.RC = 0\n", hash + "-2.4.0.1-master-" + commit, "2.4.0.1-master-" + commit],
    // The desktop app up to 0.1.10 named its builds from source by the first three numbers.
    ["M.SUITE_PATCH = 1\nM.RC = 0\n", hash + "-2.4.0-master-" + commit, "2.4.0-master-" + commit],
    ["M.SUITE_PATCH = 0\nM.RC = 1\n", hash + "-2.4.0-master-" + commit, "2.4.0-master-" + commit],
    ["M.SUITE_PATCH = 1\nM.RC = 0\n", hash + "-2.4.01-master-" + commit, "2.4.0.1"],
    // A build.txt that is left over from a release, or names no version, does not count.
    ["M.SUITE_PATCH = 1\nM.RC = 0\n", hash + "-2.4.0-RC2", "2.4.0.1"],
    ["M.SUITE_PATCH = 0\nM.RC = 1\n", "059fe7cd", "2.4.0-RC1"]
  ]) {
    const card = await countingCard({ ...fieldCardFiles, "SCRIPTS/RFSUITE/core/lib/version.lua": lines + more, "SCRIPTS/RFSUITE/core/build.txt": build + "\n" });
    assert.deepEqual(taken(await recognise(card), "edgetx-suite"), ["edgetx-suite", version, "en", build], build);
    assert.deepEqual(card.calls, { kind: 0, list: 3, read: 7, size: 0 });
  }
});

test("a build from source whose version file names nothing is named by its build.txt; a release stays unknown", async () => {
  const core = "SCRIPTS/RFSUITE/core/", file = core + "lib/version.lua";
  for (const [build, version] of [["0123456789abcdef-0.3.1-master-0123456789ab", "0.3.1-master-0123456789ab"], ["0123456789abcdef-2.4.0-RC1-master-0123456789ab", "2.4.0-RC1-master-0123456789ab"], ["0123456789abcdef-2.4.0.1-master-0123456789ab", "2.4.0.1-master-0123456789ab"],
    ["0123456789abcdef-0.3.1", null], ["0123456789abcdef-2.4.0.1", null], ["0123456789abcdef-2.4.0-RC1", null], ["0123456789abcdef-0.4.0-20260908", null], ["059fe7cd", null]]) {
    const files = { ...fieldCardFiles, [core + "build.txt"]: build + "\n" }, card = await countingCard(files), plain = card.read.bind(card);
    card.read = async (path) => { if (path === file) throw new DOMException("not readable", "NotReadableError"); return plain(path); };
    assert.deepEqual(taken(await recognise(card), "edgetx-suite"), ["edgetx-suite", version, "en", build], build);
    assert.deepEqual(taken(await recognise(await countingCard({ ...files, [file]: "" })), "edgetx-suite"), ["edgetx-suite", version, "en", build], build + ", an empty version file");
  }
});

test("a suite built from source is told from the release of the same number by its build.txt, with no more reads", async () => {
  for (const [build, version] of [["0123456789abcdef-0.3.1-master-0123456789ab\n", "0.3.1-master-0123456789ab"], ["0123456789abcdef-0.3.1\n", "0.3.1"],
    ["0123456789abcdef-0.4.0-master-0123456789ab\n", "0.3.1"], ["059fe7cd\n", "0.3.1"]]) {
    const card = await countingCard({ ...fieldCardFiles, "SCRIPTS/RFSUITE/core/build.txt": build });
    assert.equal((await recognise(card)).packages[0].version, version);
    assert.deepEqual(card.calls, { kind: 0, list: 3, read: 7, size: 0 });
  }
});

test("the older layouts are still read where the listing shows them, so the entry decides the active one", async () => {
  const card = await countingCard({
    ...fieldCardFiles,
    "SCRIPTS/TOOLS/rfsuite.lua": 'loadScript("/SCRIPTS/TOOLS/rfsuite-core/main.lua")',
    "SCRIPTS/TOOLS/rfsuite-core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1\n",
    "SCRIPTS/TOOLS/rfsuite/readme.txt": "an old folder without a version"
  });
  const info = await recognise(card);
  assert.equal(info.packages[0].layout, "SCRIPTS/TOOLS/rfsuite-core");
  assert.equal(info.packages[0].version, "0.2.1");
  assert.deepEqual(info.leftovers.sort(), ["SCRIPTS/RFSUITE/core", "SCRIPTS/TOOLS/rfsuite"]);
});

test("through the browser, recognition opens 8 folders on EdgeTX, 4 on Ethos, and never a folder as a file (0.1.5: 36 and 8, and 10 wrong-kind lookups)", async () => {
  for (const [files, opened, before] of [ [fieldCardFiles, 8, 36], [fieldEthosFiles, 4, 8] ]) {
    const { root, counts } = countingRoot(files);
    await recognise(new BrowserCardStore(root));
    assert.equal(counts.getDirectoryHandle, opened, "folders opened (0.1.5: " + before + ")");
    assert.equal(counts.mismatch, 0);
  }
});

test("an installation opens each folder once per walk it needs, 27 in all with 14 to compare (0.1.5: 1016 and 137; 0.1.7: 31 and 14), and nothing as the wrong kind", async () => {
  const zip = zipFiles(fieldSuite), release = localRelease("edgetx-suite", zip, "0.3.1");
  const { root, counts } = countingRoot(fieldCardFiles);
  let phase = "", compared = 0, before = 0;
  await installPackage(new BrowserCardStore(root), release, zip, (progress) => {
    if (progress.phase === phase) return;
    if (phase === "Comparing with the card") compared = counts.getDirectoryHandle - before;
    phase = progress.phase; before = counts.getDirectoryHandle;
  });
  assert.equal(compared, 14);
  assert.equal(counts.getDirectoryHandle, 27);
  assert.equal(counts.mismatch, 0);
});

test("before an installation the card is checked once, from the root listing and RADIO/radio.yml alone", async () => {
  const card = await countingCard(fieldCardFiles);
  const zip = zipFiles(fieldSuite), release = localRelease("edgetx-suite", zip, "0.3.1");
  const phases = [];
  let checked = null;
  await installPackage(card, release, zip, ({ phase, done }) => {
    if (phase === "Checking the card") { phases.push(done); if (done === 1) checked = { ...card.calls }; }
  });
  assert.deepEqual(checked, { kind: 0, list: 1, read: 1, size: 0 });
  assert.deepEqual(phases, [0, 1], "not checked again after staging");
});

test("a written file is read back through the handle that wrote it; its next read asks the card by name", async () => {
  const { root, counts } = countingRoot({ "SCRIPTS/a.lua": "old" });
  const store = new BrowserCardStore(root), bytes = new TextEncoder().encode("new");
  const text = async (path) => new TextDecoder().decode(await store.read(path));
  await store.operation(async () => {
    await store.write("SCRIPTS/a.lua", bytes);
    const opened = counts.getFileHandle;
    assert.equal(await text("SCRIPTS/a.lua"), "new");
    assert.equal(counts.getFileHandle, opened, "read back without a lookup");
    assert.equal(await text("SCRIPTS/a.lua"), "new");
    assert.equal(counts.getFileHandle, opened + 1, "looked up by its name");
    await store.write("RFUPDATE/staging/SCRIPTS/b.lua", bytes);
    const staged = counts.getFileHandle;
    await store.read("RFUPDATE/staging/SCRIPTS/b.lua");
    await store.move("RFUPDATE/staging/SCRIPTS/b.lua", "SCRIPTS/b.lua");
    assert(counts.getFileHandle <= staged + 1, "a staged file is moved through the same handle");
    assert.equal(await text("SCRIPTS/b.lua"), "new");
    assert.equal(await store.read("RFUPDATE/staging/SCRIPTS/b.lua"), null);
  });
});

test("a file moved under another casing of its name is not answered from the handle that wrote it", async () => {
  const { root } = countingRoot({ "SCRIPTS/x.lua": "x" });
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    await store.write("RFUPDATE/staging/a.lua", new TextEncoder().encode("new"));
    await store.move("rfupdate/STAGING/A.lua", "SCRIPTS/a.lua");
    assert.equal(await store.kind("RFUPDATE/staging/a.lua"), null);
    assert.equal(await store.size("RFUPDATE/staging/a.lua"), null);
    assert.equal(await store.kind("SCRIPTS/a.lua"), "file");
  });
});

test("a move to another name leaves the kept listing right, and a listed file is removed without opening it", async () => {
  const { root, counts } = countingRoot({ "SCRIPTS/a.lua": "a", "SCRIPTS/x.luac": "x" });
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    await store.list("SCRIPTS");
    await store.move("SCRIPTS/a.lua", "SCRIPTS/b.lua");
    assert.equal(await store.kind("SCRIPTS/a.lua"), null);
    assert.equal(await store.kind("SCRIPTS/b.lua"), "file");
    const opened = counts.getFileHandle;
    await store.remove("SCRIPTS/x.luac");
    assert.equal(counts.getFileHandle, opened);
    assert.deepEqual((await store.list("SCRIPTS")).map((entry) => entry.name), ["b.lua"]);
  });
});

test("removing files leaves the folder's listing usable: it is read from the card once", async () => {
  const { root, counts } = countingRoot({ "SCRIPTS/a.luac": "a", "SCRIPTS/b.luac": "b", "SCRIPTS/c.lua": "c" });
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    assert.equal((await store.list("SCRIPTS")).length, 3);
    await store.remove("SCRIPTS/a.luac"); await store.remove("SCRIPTS/b.luac");
    assert.deepEqual((await store.list("SCRIPTS")).map((entry) => entry.name), ["c.lua"]);
    assert.equal(await store.kind("SCRIPTS/a.luac"), null);
  });
  assert.equal(counts.values, 1);
});

test("creating, writing and moving files keeps the folder's listing current: it is read from the card once", async () => {
  const { root, counts } = countingRoot({ "SCRIPTS/a.lua": "a", "RFUPDATE/staging/b.lua": "b", "RFUPDATE/staging/a.lua": "newer" });
  const store = new BrowserCardStore(root), bytes = new TextEncoder().encode("x");
  await store.operation(async () => {
    assert.equal((await store.list("SCRIPTS")).length, 1);
    assert.equal((await store.list("RFUPDATE/staging")).length, 2);
    for (let i = 0; i < 20; i++) await store.write("SCRIPTS/new" + i + ".lua", bytes);
    await store.write("SCRIPTS/sub/c.lua", bytes);
    await store.move("RFUPDATE/staging/b.lua", "SCRIPTS/b.lua");
    await store.move("RFUPDATE/staging/a.lua", "SCRIPTS/a.lua");
    const kept = (await store.list("SCRIPTS")).map((entry) => entry.kind + " " + entry.name).sort();
    assert.deepEqual(await store.list("RFUPDATE/staging"), []);
    const before = counts.values;
    const card = (await new BrowserCardStore(root).list("SCRIPTS")).map((entry) => entry.kind + " " + entry.name).sort();
    assert.deepEqual(kept, card, "the kept listing is what the card holds");
    assert(before <= 3, "SCRIPTS and staging once each, and the new folder: " + before);
  });
});

test("after a failed move both folders are read from the card again", async () => {
  const { root } = countingRoot({ "SCRIPTS/a.lua": "a", "RFUPDATE/staging/b.lua": "b" });
  const store = new BrowserCardStore({ ...root, async getDirectoryHandle(name, options) {
    const dir = await root.getDirectoryHandle(name, options);
    if (name !== "RFUPDATE") return dir;
    return { ...dir, async getDirectoryHandle(inner, more) {
      const staging = await dir.getDirectoryHandle(inner, more);
      return { ...staging, async getFileHandle(file, opts) {
        // The rename takes effect and then reports a failure, as a card can.
        const handle = await staging.getFileHandle(file, opts), move = handle.move.bind(handle);
        return { ...handle, name: file, async move(target, to) { await move(target, to); throw new Error("reported as failed"); } };
      } };
    } };
  } });
  await store.operation(async () => {
    await store.list("SCRIPTS"); await store.list("RFUPDATE/staging");
    await assert.rejects(store.move("RFUPDATE/staging/b.lua", "SCRIPTS/b.lua"), /reported as failed/);
    assert.equal(await store.kind("SCRIPTS/b.lua"), "file");
    assert.equal(await store.kind("RFUPDATE/staging/b.lua"), null);
  });
});

test("a name removed in another casing while its folder is being listed is gone from the kept listing", async () => {
  const { root } = countingRoot({ "SCRIPTS/Main.luac": "a", "SCRIPTS/c.lua": "c" });
  // As in Chrome on a card that ignores casing: a handle opened by name carries the asked-for name.
  const asked = { ...root, async getDirectoryHandle(name, options) {
    const dir = await root.getDirectoryHandle(name, options);
    return { ...dir, async getFileHandle(file, more) {
      const handle = { ...await dir.getFileHandle(file, more), name: file };
      await store.list("SCRIPTS"); // another worker lists the folder between this lookup and the removal
      return handle;
    } };
  } };
  const store = new BrowserCardStore(asked);
  await store.operation(async () => {
    await store.remove("SCRIPTS/main.luac");
    assert.equal(await store.kind("SCRIPTS/main.luac"), null);
    assert.deepEqual((await store.list("SCRIPTS")).map((entry) => entry.name), ["c.lua"]);
  });
});

test("a refused call drops what is known below its own root folder only", async () => {
  setRetryPauses([0]);
  try {
    const { root, counts } = countingRoot(fieldCardFiles);
    let refused = false;
    const refusing = { ...root, async getDirectoryHandle(name, options) {
      const handle = await root.getDirectoryHandle(name, options);
      return name !== "SOUNDS" ? handle : { ...handle, async getDirectoryHandle(inner, more) {
        if (!refused) { refused = true; throw new DOMException("changed", "InvalidStateError"); }
        return handle.getDirectoryHandle(inner, more);
      } };
    } };
    const store = new BrowserCardStore(refusing);
    await store.operation(async () => {
      await store.read("SCRIPTS/TOOLS/rfsuite.lua");
      const before = counts.getDirectoryHandle;
      await store.read("SOUNDS/rf/warn.wav");
      assert(refused);
      const after = counts.getDirectoryHandle;
      await store.read("SCRIPTS/TOOLS/rfsuite.lua");
      assert(after > before);
      assert.equal(counts.getDirectoryHandle, after, "SCRIPTS and SCRIPTS/TOOLS are still known");
    });
  } finally { setRetryPauses([100, 300, 1000]); }
});

test("parallel workers that need the same folder wait for one walk", async () => {
  const { root, counts } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    const files = ["multibeep.wav", "warn.wav", "beep.wav"].map((name) => "SOUNDS/rf/" + name);
    await Promise.all(files.map((path) => store.read(path)));
    await Promise.all(files.map((path) => store.size(path)));
  });
  assert.equal(counts.getDirectoryHandle, 2); // SOUNDS, SOUNDS/rf
});

test("outside an operation nothing is kept: each call walks from the card root, as before", async () => {
  const { root, counts } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  await store.read("SOUNDS/rf/warn.wav"); await store.read("SOUNDS/rf/beep.wav");
  assert.equal(counts.getDirectoryHandle, 4);
});

test("within an operation a name at the card root is answered from one listing of it", async () => {
  const { root, counts } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    assert.equal(await store.kind("SCRIPTS"), "directory");
    assert.equal(await store.kind("RFUPDATE", "directory"), null);
    assert.equal(await store.kind("fonts.txt"), "file");
  });
  assert.deepEqual({ ...counts }, { getDirectoryHandle: 0, getFileHandle: 0, values: 1, mismatch: 0 });
});

test("a folder the caller expects is opened as a folder first", async () => {
  const { root, counts } = countingRoot(fieldCardFiles);
  assert.equal(await new BrowserCardStore(root).kind("SCRIPTS/TOOLS", "directory"), "directory");
  assert.equal(counts.mismatch, 0);
  assert.equal(await new BrowserCardStore(root).kind("SCRIPTS/TOOLS"), "directory");
  assert.equal(counts.mismatch, 1); // without the hint a name is tried as a file first, as before
});

test("our own removal of a folder drops its handles: writing there again creates it afresh", async () => {
  const { root } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  const bytes = new TextEncoder().encode("x");
  await store.operation(async () => {
    await store.write("RFUPDATE/staging/SCRIPTS/a.lua", bytes);
    assert.equal(await store.kind("RFUPDATE/staging/SCRIPTS", "directory"), "directory");
    let removed = 0;
    await store.removeTree("RFUPDATE/staging", () => removed++);
    assert.equal(removed, 1);
    assert.equal(await store.kind("RFUPDATE/staging", "directory"), null);
    assert.deepEqual(await store.list("RFUPDATE"), []);
    await store.write("RFUPDATE/staging/SCRIPTS/a.lua", bytes);
    assert.equal(await store.kind("RFUPDATE/staging/SCRIPTS/a.lua"), "file");
    await store.remove("RFUPDATE/staging/SCRIPTS/a.lua");
    assert.deepEqual(await store.list("RFUPDATE/staging/SCRIPTS"), []);
  });
});

test("on a case-sensitive card two folders that differ in casing are never taken for each other", async () => {
  const { root } = countingRoot({ "SCRIPTS/x.lua": "upper", "scripts/x.lua": "lower", "scripts/y.lua": "only lower" }, { sensitive: true });
  const store = new BrowserCardStore(root);
  const text = async (path) => new TextDecoder().decode(await store.read(path));
  await store.operation(async () => {
    assert.equal(await text("SCRIPTS/x.lua"), "upper");
    assert.equal(await text("scripts/x.lua"), "lower");
    assert.equal((await store.list("SCRIPTS")).length, 1);
    assert.equal((await store.list("scripts")).length, 2);
    assert.equal(await store.kind("SCRIPTS/y.lua"), null);
    await store.remove("scripts/x.lua");
    assert.equal(await text("SCRIPTS/x.lua"), "upper");
    assert.equal(await store.kind("scripts/x.lua"), null);
  });
});

test("a change through one casing drops the listing kept under another", async () => {
  const { root } = countingRoot({ "SCRIPTS/x.lua": "x" });
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    assert.equal((await store.list("scripts")).length, 1);
    await store.write("SCRIPTS/new.lua", new TextEncoder().encode("n"));
    assert.equal((await store.list("scripts")).length, 2);
    await store.remove("SCRIPTS/new.lua");
    assert.equal((await store.list("scripts")).length, 1);
  });
});

test("a kept folder handle the card no longer knows is walked again once from the card root", async () => {
  const { root, removeBehind } = countingRoot(fieldCardFiles);
  const store = new BrowserCardStore(root);
  await store.operation(async () => {
    assert.equal((await store.list("SOUNDS/rf")).length, 4);
    removeBehind("SOUNDS/rf");
    // Listing it again uses the kept listing; writing into it walks again and creates the folder.
    await store.write("SOUNDS/rf/new.wav", new TextEncoder().encode("new"));
    assert.equal(await store.kind("SOUNDS/rf/new.wav"), "file");
    assert.deepEqual((await store.list("SOUNDS/rf")).map((entry) => entry.name), ["new.wav"]);
  });
});

test("a retry after InvalidStateError walks from the card root again", async () => {
  setRetryPauses([0]);
  try {
    const { root, counts } = countingRoot(fieldCardFiles);
    // The first file lookup in SOUNDS/rf is refused once, as Chrome refuses a call on a FAT card.
    let refused = false;
    const refusing = (handle, path) => ({ ...handle,
      async getDirectoryHandle(name, options) { return refusing(await handle.getDirectoryHandle(name, options), path ? path + "/" + name : name); },
      async getFileHandle(name, options) {
        if (path === "SOUNDS/rf" && !refused) { refused = true; throw new DOMException("changed", "InvalidStateError"); }
        return handle.getFileHandle(name, options);
      } });
    const store = new BrowserCardStore(refusing(root, ""));
    await store.operation(async () => {
      assert.equal(new TextDecoder().decode(await store.read("SOUNDS/rf/warn.wav")), "warn");
    });
    assert(refused);
    assert.equal(counts.getDirectoryHandle, 4, "SOUNDS and SOUNDS/rf opened by the first attempt and again by the retry");
  } finally { setRetryPauses([100, 300, 1000]); }
});
