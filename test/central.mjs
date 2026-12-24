import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { preparePackage } from "../dist/app/prepare.js";
import { installPackage, resumeInstallation, cancelInstallation, pendingTransaction } from "../dist/app/transaction.js";
import { recognise } from "../dist/app/recognise.js";
import { matchAsset, channelForTag, validateCatalog } from "../dist/app/catalog.js";
import { edgetxAdvice, edgetxLevel, policies, smallDisplay, smallDisplays } from "../dist/app/policies.js";
import { MemoryCard, zipFiles, localRelease, suiteFiles, luaFiles, ethosFiles, edgetxCard, ethosCard } from "./fixtures.mjs";

const suite = zipFiles(suiteFiles), suiteRelease = localRelease("edgetx-suite", suite);
const lua = zipFiles(luaFiles), luaRelease = localRelease("lua-scripts", lua);
const ethos = zipFiles(ethosFiles), ethosRelease = localRelease("ethos-suite", ethos);

const text = (store, path) => store.text(path);
async function verifySuite(card) {
  assert.equal(await text(card, "SCRIPTS/RFSUITE/core/lib/feature.lua"), "new code");
  assert.equal(await text(card, "SCRIPTS/TOOLS/rfsuite.lua"), suiteFiles["SCRIPTS/TOOLS/rfsuite.lua"]);
  assert.equal(await text(card, "SCRIPTS/TOOLS/rfsuite.luac"), null);
  assert.equal(await card.kind("SCRIPTS/TOOLS/rfsuite-core"), null);
  assert.equal(await text(card, "SCRIPTS/TOOLS/rfsuite.user/preferences.ini"), "old layout user data");
  assert.equal(await text(card, "SCRIPTS/RFSUITE/user/preferences.ini"), "new layout user data");
  assert.equal(await text(card, "MODELS/model.yml"), "pilot model");
  assert.equal(await text(card, "SCRIPTS/TOOLS/other.lua"), "other tool");
  assert.equal(await text(card, "SOUNDS/rf/custom.wav"), "custom sound");
  assert.equal(await pendingTransaction(card), null);
  assert.equal(await card.kind("RFUPDATE"), null);
}

test("catalogue maps only official assets to their release channel", () => {
  assert.deepEqual(matchAsset("edgetx-suite", "snapshot/0.3.0", "rfsuite-radio-install-v0.3.0_de.zip"), { version: "0.3.0", language: "de" });
  assert.equal(channelForTag("release/2.3.0-RC3"), "candidate");
  assert.equal(matchAsset("ethos-suite", "release/2.3.0", "rfsuite-updater-windows.zip"), null);
  assert.equal(matchAsset("lua-scripts", "snapshot/2.3.0-20260211", "rotorflight-lua-scripts-snapshot-2.3.0-20260211.zip").language, "all");
});

test("catalogue carries the reviewed ownership policy and rejects a modified one", () => {
  const catalogue = { format: 1, generatedAt: "2026-01-01T00:00:00Z", packages: structuredClone(Object.values(policies)), releases: [] };
  assert.equal(validateCatalog(catalogue).packages.length, 3);
  catalogue.packages[0].protectedPaths = [];
  assert.throws(() => validateCatalog(catalogue), /ownership differs/);
});

test("suite updates the old layout, preserves user data and writes entries last", async () => {
  const card = await edgetxCard();
  const prior = await recognise(card);
  assert.equal(prior.packages[0].version, "0.2.1");
  await installPackage(card, suiteRelease, suite);
  await verifySuite(card);
  const newInfo = await recognise(card);
  assert.equal(newInfo.packages[0].version, "1.0.0");
  assert.equal(newInfo.packages[0].language, "en");
  const actualWrites = card.operations.filter(([op, path]) => op === "write" && !path.startsWith("RFUPDATE/"));
  const firstEntry = actualWrites.findIndex(([, path]) => path === "SCRIPTS/TOOLS/rfsuite.lua");
  assert(firstEntry > actualWrites.findIndex(([, path]) => path.endsWith("feature.lua")));
  assert(!actualWrites.some(([, path]) => path.includes("/user/") || path.includes("rfsuite.user")));
});

test("Lua scripts coexist with suite, preserve settings and remove stale bytecode", async () => {
  const card = await edgetxCard();
  await installPackage(card, suiteRelease, suite);
  await installPackage(card, luaRelease, lua);
  await verifySuite(card);
  assert.equal(await text(card, "SCRIPTS/RF2/settings.lua"), "pilot settings");
  assert.equal(await text(card, "WIDGETS/RfTool/main.luac"), null);
  assert.equal(await text(card, "SCRIPTS/RF2/old.lua"), null);
  assert.equal((await recognise(card)).packages.find((p) => p.id === "lua-scripts").version, "1.0.0");
});

test("Ethos installs flat manifest package only into scripts/rfsuite", async () => {
  const card = await ethosCard();
  await installPackage(card, ethosRelease, ethos);
  assert.equal(await text(card, "scripts/rfsuite/lib/code.lua"), "new code");
  assert.equal(await text(card, "scripts/rfsuite/main.luac"), null);
  assert.equal(await text(card, "scripts/rfsuite/lib/obsolete.lua"), null);
  assert.equal(await text(card, "scripts/other/main.lua"), "other script");
  assert.equal(await text(card, "models/model.bin"), "pilot model");
  assert.equal((await recognise(card)).packages[0].language, "en");
  await assert.rejects(installPackage(card, suiteRelease, suite), /EdgeTX/);
});

test("unknown card, wrong ZIP digest, unsafe paths and foreign transaction are refused before writes", async () => {
  const unknown = new MemoryCard();
  await assert.rejects(installPackage(unknown, suiteRelease, suite), /card/);
  assert.equal(unknown.operations.length, 0);
  const card = await edgetxCard();
  const bad = zipFiles({ ...suiteFiles, "../MODELS/model.yml": "bad" });
  await assert.rejects(installPackage(card, localRelease("edgetx-suite", bad), bad), /Invalid card path/);
  await assert.rejects(installPackage(card, suiteRelease, lua), /SHA-256/);
  const outside = zipFiles({ ...suiteFiles, "MODELS/model.yml": "bad" });
  await assert.rejects(installPackage(card, localRelease("edgetx-suite", outside), outside), /permitted package layout/);
  assert.equal(card.operations.length, 0);
  await card.put("RFUPDATE/foreign.txt", "keep");
  await assert.rejects(installPackage(card, suiteRelease, suite), /Unrecognised RFUPDATE/);
  assert.equal(await text(card, "RFUPDATE/foreign.txt"), "keep");
});

test("stage failure leaves old entries and can resume only with original ZIP", async () => {
  const card = await edgetxCard();
  card.fault = (operation, path) => { if (operation === "write" && path.includes("RFUPDATE/staging") && path.endsWith("feature.lua")) throw new Error("Injected stage failure"); };
  await assert.rejects(installPackage(card, suiteRelease, suite), /Injected stage/);
  assert.equal((await pendingTransaction(card)).phase, "staging");
  assert((await text(card, "SCRIPTS/TOOLS/rfsuite.lua")).includes("rfsuite-core"));
  card.fault = null;
  await assert.rejects(resumeInstallation(card, lua), /SHA-256/);
  await assert.rejects(resumeInstallation(card), /original ZIP/);
  await resumeInstallation(card, suite);
  await verifySuite(card);
});

test("allocation failure keeps old suite and permits cancelling", async () => {
  const card = await edgetxCard();
  card.fault = (op, path) => { if (op === "write" && path === "RFUPDATE/reserve.bin") throw new Error("No space"); };
  await assert.rejects(installPackage(card, suiteRelease, suite), /No space/);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  assert((await text(card, "SCRIPTS/TOOLS/rfsuite.lua")).includes("rfsuite-core"));
  card.fault = null;
  await cancelInstallation(card);
  assert.equal(await pendingTransaction(card), null);
  assert.equal(await text(card, "SCRIPTS/TOOLS/rfsuite-core/lib/obsolete.lua"), "old code");
});

test("an unreadable owned tree or entry-directory conflict stops before existing entries are removed", async () => {
  const card = await edgetxCard();
  await card.put("SCRIPTS/FUNCTIONS/rfsbg.lua/foreign.txt", "keep");
  await assert.rejects(installPackage(card, suiteRelease, suite), /blocks an entry file/);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  assert((await text(card, "SCRIPTS/TOOLS/rfsuite.lua")).includes("rfsuite-core"));
  await cancelInstallation(card);
  assert.equal(await text(card, "SCRIPTS/FUNCTIONS/rfsbg.lua/foreign.txt"), "keep");
  await card.remove("SCRIPTS/FUNCTIONS/rfsbg.lua", true);
  const original = card.list.bind(card);
  card.list = async (path) => {
    if (path === "SCRIPTS/TOOLS/rfsuite-core") throw new Error("Cannot read old code");
    return original(path);
  };
  await assert.rejects(installPackage(card, suiteRelease, suite), /Cannot read old code/);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  assert((await text(card, "SCRIPTS/TOOLS/rfsuite.lua")).includes("rfsuite-core"));
  card.list = original;
  await cancelInstallation(card);
});

test("apply failure leaves staged data and survives a restart without another download", async () => {
  const card = await edgetxCard();
  card.fault = (op, path) => { if (op === "write" && path === "SCRIPTS/RFSUITE/core/lib/feature.lua") throw new Error("Card disconnected"); };
  await assert.rejects(installPackage(card, suiteRelease, suite), /Card disconnected/);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  assert.equal(await text(card, "SCRIPTS/TOOLS/rfsuite.lua"), null);
  assert.equal(await text(card, "RFUPDATE/staging/SCRIPTS/RFSUITE/core/lib/feature.lua"), "new code");
  await assert.rejects(cancelInstallation(card), /Resume/);
  card.fault = null;
  await resumeInstallation(card);
  await verifySuite(card);
});

test("entry write failure and partial cleanup both recover", async () => {
  const card = await edgetxCard();
  card.fault = (op, path) => { if (op === "write" && path === "SCRIPTS/FUNCTIONS/rfsbg.lua") throw new Error("Entry interruption"); };
  await assert.rejects(installPackage(card, suiteRelease, suite), /Entry interruption/);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  card.fault = (op, path) => { if (op === "remove" && path === "RFUPDATE/staging") throw new Error("Cleanup interrupted"); };
  await assert.rejects(resumeInstallation(card), /Cleanup interrupted/);
  assert.equal((await pendingTransaction(card)).phase, "complete");
  const before = await text(card, "SCRIPTS/TOOLS/rfsuite.lua");
  card.fault = null;
  await card.remove("RFUPDATE/staging", true); // Simulate staging already removed at disconnect.
  await resumeInstallation(card);
  assert.equal(await text(card, "SCRIPTS/TOOLS/rfsuite.lua"), before);
  await verifySuite(card);
});

test("staging corruption is refused before further card writes", async () => {
  const card = await edgetxCard();
  card.fault = (op, path) => { if (op === "write" && path === "SCRIPTS/RFSUITE/core/lib/feature.lua") throw new Error("Interrupted"); };
  await assert.rejects(installPackage(card, suiteRelease, suite), /Interrupted/);
  card.fault = null;
  await card.put("RFUPDATE/staging/SCRIPTS/RFSUITE/core/lib/feature.lua", "broken");
  card.operations = [];
  await assert.rejects(resumeInstallation(card), /File verification failed/);
  assert.equal(card.operations.length, 0);
  await resumeInstallation(card, suite);
  await verifySuite(card);
});

if (process.env.REAL_PACKAGES === "1") {
  for (const [id, file, version, lang] of [
    ["edgetx-suite", "suite.zip", "0.3.0", "en"],
    ["lua-scripts", "scripts.zip", "2.3.0.1", "all"],
    ["ethos-suite", "rotorflight-lua-ethos-suite-2.3.0-en.zip", "2.3.0", "en"]
  ]) test("real release " + id + " validates and installs", async () => {
    const bytes = await readFile(new URL("../packages/" + file, import.meta.url));
    const release = localRelease(id, bytes, version, lang);
    const prepared = await preparePackage(release, bytes);
    const card = id === "ethos-suite" ? await ethosCard() : await edgetxCard();
    await installPackage(card, release, bytes);
    assert.equal(await pendingTransaction(card), null);
    assert.equal((await recognise(card)).packages.find((p) => p.id === id)?.version?.startsWith(version), true);
    console.log(id, prepared.files.length, prepared.files.reduce((sum, f) => sum + f.size, 0));
  });
}

// The advice on the EdgeTX the radio runs (issue #14), read from RADIO/radio.yml as the card summary does.
const edgetxFixtures = [ ["2.10.5", "unsupported"], ["2.11.0", "older"], ["2.12.5", "older"], ["2.12.6", null], ["3.0.0", null],
  ["2.12.6-nightly", null], ["2.10.5+custom", null], ["custom", null] ];
test("the EdgeTX on the card: below 2.11 a warning, below 2.12.6 a hint, from 2.12.6 on and unparsable nothing", async () => {
  for (const [semver, level] of edgetxFixtures) {
    const card = new MemoryCard();
    await card.put("RADIO/radio.yml", "board: gx15\nsemver: " + semver + "\n");
    const info = await recognise(card);
    assert.equal(info.firmware, semver);
    assert.equal(edgetxLevel(info.firmware), level, semver);
  }
  assert.equal(edgetxLevel(null), null);
  assert.equal(edgetxLevel("2.12"), null, "only a full release version is compared");
});

test("a radio whose display RFSuite for EdgeTX is not made for is known by its board", async () => {
  for (const [board, size] of [["gx10", "320x240"], ["GX10", "320x240"], ["nv14", "320x480"], ["pocket", "128x64"], ["x9d+2019", "212x64"],
    ["tx15", null], ["gx15", null], ["TX16S", null], ["tx16smk3", null], ["a-new-radio", null], ["", null]]) {
    const card = new MemoryCard();
    await card.put("RADIO/radio.yml", "board: " + board + "\nsemver: 2.12.6\n");
    assert.equal(smallDisplay((await recognise(card)).board), size, board);
  }
  assert.equal(smallDisplay(null), null);
  assert.equal(smallDisplay("constructor"), null);
  for (const size of Object.keys(smallDisplays)) assert(Number(size.split("x")[0]) < 480, size);
});

test("the radios with a small display are the same in the web page and the desktop app", async () => {
  const core = await readFile(new URL("../standalone/core.py", import.meta.url), "utf8");
  assert.deepEqual(JSON.parse(core.match(/^SMALL_DISPLAYS = (\{[^}]*\})$/m)[1]), smallDisplays);
});

test("the EdgeTX advice numbers are the same in the web page and the desktop app", async () => {
  const core = await readFile(new URL("../standalone/core.py", import.meta.url), "utf8");
  const desktop = JSON.parse(core.match(/^EDGETX_ADVICE = (\{.*\})$/m)[1]);
  assert.deepEqual(desktop, { ...edgetxAdvice });
  assert.deepEqual({ ...edgetxAdvice }, { packageId: "edgetx-suite", floor: "2.11.0", recommended: "2.12.6" });
});
