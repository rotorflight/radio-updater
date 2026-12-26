import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserCardStore } from "../dist/app/browser-store.js";
import { cancelInstallation, installPackage, pendingTransaction, resumeInstallation } from "../dist/app/transaction.js";
import { countingRoot, localRelease, suiteFiles, zipFiles } from "./fixtures.mjs";

// Whole installations on a FAT card as Chrome shows it on macOS, with a companion file "._name" beside
// every file and folder (the rules stand at countingRoot in fixtures.mjs). The desktop app has the same
// tests in standalone/test_mac_companions.py, there also on a real FAT image on macOS.
const pilot = {
  "RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n", "MODELS/model.yml": "pilot model", "SCRIPTS/TOOLS/other.lua": "other tool",
  "SCRIPTS/RFSUITE/user/preferences.ini": "pilot settings", "SOUNDS/rf/custom.wav": "custom sound",
  "MODELS/._model.yml": "companion", "SCRIPTS/RFSUITE/user/._preferences.ini": "companion", "SOUNDS/rf/._custom.wav": "companion"
};
const { "SCRIPTS/RFSUITE/user/preferences.ini": _defaults, ...suite } = suiteFiles;
const older = { ...suite, "SCRIPTS/RFSUITE/core/lib/feature.lua": "old code", "SCRIPTS/RFSUITE/core/lib/obsolete.lua": "old code",
  "SCRIPTS/RFSUITE/core/dropped/deep/old.lua": "in a folder the new package no longer has", "WIDGETS/rfsuite/helper.lua": "old helper" };
const zips = new Map([older, suite].map((files) => [files, zipFiles(files)]));
const install = async (card, files) => {
  let counts;
  await installPackage(new BrowserCardStore(card.root), localRelease("edgetx-suite", zips.get(files)), zips.get(files),
    (progress) => { counts = progress.summary?.counts; });
  return counts;
};
const text = async (card, path) => { const bytes = await new BrowserCardStore(card.root).read(path); return bytes && new TextDecoder().decode(bytes); };
const kind = (card, path) => new BrowserCardStore(card.root).kind(path);
const pending = (card) => pendingTransaction(new BrowserCardStore(card.root));

async function assertInstalled(card, files) {
  for (const [path, content] of Object.entries({ ...files, ...pilot })) assert.equal(await text(card, path), content, path);
  if (files !== older) for (const path of ["SCRIPTS/RFSUITE/core/lib/obsolete.lua", "SCRIPTS/RFSUITE/core/lib/._obsolete.lua",
    "SCRIPTS/RFSUITE/core/dropped", "SCRIPTS/RFSUITE/core/._dropped", "WIDGETS/rfsuite/helper.lua"]) assert.equal(await kind(card, path), null, path);
  assert.equal(await pending(card), null);
  assert.equal(await kind(card, "RFUPDATE"), null);
}

/** With `move()` on the prototype, as in Chromium, files are moved into place; without it they are copied. */
async function withMove(moves, work) {
  const before = globalThis.FileSystemFileHandle;
  globalThis.FileSystemFileHandle = moves ? class { move() {} } : class {};
  try { await work(); } finally { globalThis.FileSystemFileHandle = before; }
}
const orders = [true, "first"]; // the companions behind their files in a listing, or before them

test("the card of these tests keeps companions as macOS does", async () => {
  const card = countingRoot({}, { mac: true }), store = new BrowserCardStore(card.root);
  await store.write("a/file", new Uint8Array(1)); await store.write("b/other", new Uint8Array(1));
  assert.deepEqual((await store.list("a")).map((entry) => entry.name), ["file", "._file"]);
  await store.move("a/file", "b/moved");
  assert.deepEqual(await store.list("a"), []);
  assert.deepEqual((await store.list("b")).map((entry) => entry.name).sort(), ["._moved", "._other", "moved", "other"]);
  await store.remove("b/moved");
  assert.deepEqual((await store.list("b")).map((entry) => entry.name), ["other", "._other"]);
  await (await card.root.getDirectoryHandle("b")).removeEntry("other");
  await assert.rejects((await card.root.getDirectoryHandle("b")).removeEntry("._other"), { name: "NotFoundError" });
  await (await card.root.getDirectoryHandle("a")).getFileHandle("._alone", { create: true });
  await assert.rejects(card.root.removeEntry("a"), { name: "InvalidModificationError" }, "Chrome counts a companion as an entry");
  await store.remove("a/._alone");
  await store.remove("a", false, "directory");
  assert.equal(await store.kind("._a"), null);
});

for (const moves of [true, false]) for (const mac of orders) {
  const name = (moves ? "moved" : "copied") + ", companions " + (mac === "first" ? "first" : "behind their files");
  test("a first installation, an update and the same version again complete (" + name + ")", () => withMove(moves, async () => {
    const card = countingRoot(pilot, { mac });
    await install(card, older); await assertInstalled(card, older);
    assert.equal(await kind(card, "WIDGETS/rfsuite/._main.lua"), "file");
    assert.equal((await install(card, suite)).removed, 3, "companions are not counted"); await assertInstalled(card, suite);
    await install(card, suite); await assertInstalled(card, suite);
  }));
}

for (const moves of [true, false]) test("every interruption after the first journal is finished, on the same Mac and on another computer (" + (moves ? "moved" : "copied") + ")", () => withMove(moves, async () => {
  const changes = {};
  let empty = 0;
  for (const start of ["update", "first installation"]) for (const later of [...orders, "another computer"]) {
    let change = 1;
    for (let cut = true; cut; change++) {
      const where = start + ", " + later + ", change " + change;
      let count = -Infinity;
      const card = countingRoot(pilot, { mac: later === "first" ? "first" : true,
        before: () => { if (++count >= change) throw new DOMException("the card is gone", "NoModificationAllowedError"); } });
      if (start === "update") await install(card, older);
      count = 0;
      cut = await install(card, suite).then(() => false, (error) => { assert.equal(error.message, "the card is gone", where); return true; });
      count = -Infinity;
      if (later === "another computer") card.onMac(false);
      // Cut between making the very first journal and filling it: an empty one is refused on any card,
      // with or without companions, and nothing else was written yet.
      if (await text(card, "RFUPDATE/transaction.json") === "") {
        empty++; assert(change <= 3, where); await assert.rejects(pending(card), /Cannot read the existing updater transaction/); continue;
      }
      const zip = zips.get(suite);
      try {
        if (await pending(card)) await resumeInstallation(new BrowserCardStore(card.root), zip); else await install(card, suite);
        await assertInstalled(card, suite);
      } catch (error) { error.message = where + ": " + error.message; throw error; }
    }
    changes[start + ", " + later] = change;
  }
  assert(Math.min(...Object.values(changes)) > 25, JSON.stringify(changes)); // cut, and not only at the beginning
  assert.equal(empty, Object.keys(changes).length, "one such cut in each run");
}));

test("a staged package is discarded", () => withMove(true, async () => {
  for (const mac of orders) {
    let armed = false;
    const card = countingRoot(pilot, { mac, before: () => { if (armed) throw new DOMException("the card is gone", "NoModificationAllowedError"); } });
    await install(card, older);
    const store = new BrowserCardStore(card.root), write = store.write.bind(store);
    store.write = async (path, bytes) => { if (path === "RFUPDATE/reserve.bin") armed = true; return write(path, bytes); };
    await assert.rejects(installPackage(store, localRelease("edgetx-suite", zips.get(suite)), zips.get(suite)), /the card is gone/);
    armed = false;
    assert.equal((await pending(card)).phase, "ready");
    await cancelInstallation(new BrowserCardStore(card.root));
    await assertInstalled(card, older);
  }
}));

/** The state version 0.2.0 stopped in: complete, only the journal and its companion left. */
async function leftBehind() {
  let journal = null;
  const card = countingRoot(pilot, { mac: true }), store = new BrowserCardStore(card.root), write = store.write.bind(store);
  store.write = async (path, bytes) => { if (path === "RFUPDATE/transaction.json") journal = bytes; return write(path, bytes); };
  await installPackage(store, localRelease("edgetx-suite", zips.get(suite)), zips.get(suite));
  await write("RFUPDATE/transaction.json", journal);
  assert.equal(await kind(card, "RFUPDATE/._transaction.json"), "file");
  assert.equal((await pending(card)).phase, "complete");
  return card;
}

test("a card version 0.2.0 stopped on is finished by Resume, also after the Finder showed the folder", async () => {
  for (const finder of [0, 1, 2]) {
    const card = await leftBehind(), workspace = await card.root.getDirectoryHandle("RFUPDATE");
    card.onMac(false); // so that each file is there or not as the case says
    for (const name of [".DS_Store", "._.DS_Store"].slice(0, finder)) await workspace.getFileHandle(name, { create: true });
    card.onMac(true);
    await resumeInstallation(new BrowserCardStore(card.root));
    await assertInstalled(card, suite);
  }
});

test("anything else in the workspace is still refused", async () => {
  for (const name of ["notes.txt", "._notes.txt", "._transaction.json.bak", "._staging/", ".DS_Store/"]) {
    const folder = name.endsWith("/"), entry = name.replace("/", "");
    const card = await leftBehind(), workspace = await card.root.getDirectoryHandle("RFUPDATE");
    if (folder) await workspace.getDirectoryHandle(entry, { create: true }); else await workspace.getFileHandle(entry, { create: true });
    await assert.rejects(resumeInstallation(new BrowserCardStore(card.root)), /Unexpected files remain/, name);
    assert.equal(await kind(card, "RFUPDATE/" + entry), folder ? "directory" : "file");
    assert.equal(await kind(card, "RFUPDATE/._transaction.json"), "file", "nothing is removed before the refusal");
    assert.equal((await pending(card)).phase, "complete");
  }
});

test("a folder without a journal is refused unless only files of macOS are left", async () => {
  const only = { "RFUPDATE/.DS_Store": "", "RFUPDATE/._transaction.json": "", "RFUPDATE/._native-writes": "", "RFUPDATE/native-writes/tmp1": "" };
  assert.equal(await pending(countingRoot({ ...pilot, ...only })), null);
  await assert.rejects(pending(countingRoot({ ...pilot, ...only, "RFUPDATE/._notes.txt": "" })), /Unrecognised RFUPDATE/);
});

test("only what is gone counts as removed", async () => {
  // Another error of the same call, a card that is gone as a whole, and an entry that is still there
  // stay the errors they are.
  const files = { "RFUPDATE/staging/a": "1", "SCRIPTS/RFSUITE/core/a": "1" };
  const nothing = () => {};
  const pulled = (card) => { card.removeBehind("RFUPDATE"); card.removeBehind("SCRIPTS"); };
  const entries = (card) => { card.removeBehind("RFUPDATE/staging/a"); card.removeBehind("SCRIPTS/RFSUITE/core/a"); };
  // The folder was made anew behind the updater, with the same file in it: its old handle finds nothing.
  const replaced = (card) => { for (const folder of ["RFUPDATE/staging", "SCRIPTS/RFSUITE/core"]) card.replaceBehind(folder); };
  for (const [name, behind, removed] of [["NoModificationAllowedError", nothing], ["NoModificationAllowedError", entries], ["NotFoundError", nothing],
    ["NotFoundError", pulled], ["NotFoundError", replaced], ["NotFoundError", entries, true]]) {
    for (const act of [(store) => store.removeTree("RFUPDATE/staging", () => {}), (store) => store.remove("SCRIPTS/RFSUITE/core/a")]) {
      let first = true;
      const card = countingRoot(files, { before: () => { if (first) { first = false; behind(card); throw new DOMException("refused", name); } } });
      const done = act(new BrowserCardStore(card.root));
      if (removed) await done; else await assert.rejects(done, { name, message: "refused" });
    }
  }
  // On a card that tells upper from lower case, the entry is looked for again as it was found before.
  const asked = "SCRIPTS/RFSUITE/core/a";
  for (const there of ["SCRIPTS/RFSUITE/Core/a", "SCRIPTS/RFSUITE/core/A", "Scripts/RFSUITE/core/A"]) {
    for (const really of [false, true]) {
      let first = true;
      const card = countingRoot({ [there]: "1" }, { sensitive: true, before: () => {
        if (first) { first = false; if (really) card.removeBehind(there); card.reset(); throw new DOMException("refused", "NotFoundError"); } } });
      const done = new BrowserCardStore(card.root).remove(asked);
      if (really) await done; else await assert.rejects(done, { name: "NotFoundError", message: "refused" }, there);
      assert.equal(first, false, "the removal was tried");
      if (there === "SCRIPTS/RFSUITE/core/A") assert.equal(card.counts.values, 0, "no folder is listed to look for an entry again");
    }
  }
});
