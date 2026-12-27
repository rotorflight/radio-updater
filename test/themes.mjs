// The dashboard themes: the list, what a row offers, the texts, and the writer that puts one theme into the
// pilot's user folder, cut short at every write. The desktop app's tests are standalone/test_themes.py.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { BrowserCardStore } from "../dist/app/browser-store.js";
import { sha256 } from "../dist/app/hash.js";
import { installedThemes, installTheme, loadThemeIndex, prepareTheme, putTextsIn, removeTheme, suiteRelease, themeOffer, themeQuestion, themesFolder,
  ThemesChanged, validateThemeIndex } from "../dist/app/themes.js";
import { recognise } from "../dist/app/recognise.js";
import { cancelInstallation, installPackage, resumeInstallation } from "../dist/app/transaction.js";
import { countingRoot, edgetxCard, localRelease, MemoryCard, suiteFiles, zipFiles } from "./fixtures.mjs";

const here = new URL("./themes/", import.meta.url);
const raw = await readFile(new URL("themes.json", here), "utf8");
const index = validateThemeIndex(JSON.parse(raw)), byId = (id) => index.themes.find((theme) => theme.id === id);
const cases = JSON.parse(await readFile(new URL("./theme-cases.json", import.meta.url), "utf8"));
const encoder = new TextEncoder(), decoder = new TextDecoder();
const suiteOf = (tag, language) => ({ ...index.suites.find((suite) => suite.tag === tag), language });
const DE = suiteOf("snapshot/0.3.0", "de"), EN = suiteOf("snapshot/0.3.0", "en"), tiles = byId("demo-tiles");
const base = new URL("https://updater.example/");

/** Answers what the page build publishes, from the fixture themes; `asked` holds the addresses. */
function publishing(change = (url, bytes) => new Response(bytes)) {
  const asked = [], before = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const path = new URL(url).pathname;
    if (path === "/themes.json") return change(path, encoder.encode(raw));
    const [, , commit, id, ...rest] = path.split("/");
    assert.equal(commit, index.commit);
    return change(path, await readFile(new URL("repository/themes/" + id + "/" + rest.join("/"), here)));
  };
  return { asked, done() { globalThis.fetch = before; } };
}
async function prepared(theme = tiles, suite = DE) {
  const site = publishing();
  try { return await prepareTheme(base, index, theme, suite); } finally { site.done(); }
}
const NEW = "SCRIPTS/RFSUITE/user/dashboard/", OLD = "SCRIPTS/TOOLS/rfsuite.user/dashboard/";
async function pilotCard(files = {}) {
  const card = new MemoryCard();
  for (const [path, content] of Object.entries({ "RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n", "MODELS/model.yml": "pilot model",
    "SCRIPTS/RFSUITE/user/preferences.lua": "pilot settings", [NEW + "mine/init.lua"]: "the pilot's own theme", ...files })) await card.put(path, content);
  card.operations = [];
  return card;
}
const contents = (card) => Object.fromEntries([...card.files.values()].map((file) => [file.path, decoder.decode(file.bytes)]).sort());
const below = (card, folder) => Object.fromEntries(Object.entries(contents(card)).filter(([path]) => path.startsWith(folder)).map(([path, text]) => [path.slice(folder.length), text]));

for (const c of cases.releases) test("themes, the suite on the card: " + c.name, () => assert.deepEqual(suiteRelease(index, c.installed ?? undefined), c.suite));
for (const c of cases.cards) test("themes, the files on the card: " + c.name, async () => {
  const card = new MemoryCard();
  for (const [path, content] of Object.entries({ ...cases.card, ...c.files })) await card.put(path, content);
  assert.deepEqual(suiteRelease(index, (await recognise(card)).packages.find((entry) => entry.id === "edgetx-suite")), c.suite);
});
for (const c of cases.offers) test("themes, a row: " + c.name, () => {
  const theme = c.theme && { ...byId(c.theme), ...c.change };
  const installed = c.installed && { folder: "x", record: c.installed === "own" ? null : c.installed };
  assert.deepEqual(themeOffer(theme, c.suite && suiteOf(...c.suite), installed), c.offer);
});
for (const c of cases.texts) test("themes, the texts: " + c.name, () => {
  const put = () => decoder.decode(putTextsIn(encoder.encode(c.source), c.table));
  if (c.result === null) assert.throws(put, /A text of the theme is missing/); else assert.equal(put(), c.result);
});

test("themes: a list that is not what the page build writes is refused", () => {
  const broken = (change) => { const value = JSON.parse(raw); change(value, value.themes[2]); return value; };
  for (const [name, change] of Object.entries({
    format: (value) => { value.format = 2; }, date: (value) => { value.generatedAt = "yesterday"; }, commit: (value) => { value.commit = "../x"; },
    tag: (value) => { value.suites[0].tag = "master"; }, "the same id twice": (value) => { value.themes.push(value.themes[0]); },
    id: (_, theme) => { theme.id = "../../RFUPDATE"; }, path: (_, theme) => { theme.files[0].path = "../init.lua"; }, digest: (_, theme) => { theme.files[0].sha256 = "x"; },
    "no init.lua": (_, theme) => { theme.files = theme.files.filter((file) => file.path !== "init.lua"); }, "a record of its own": (_, theme) => { theme.files[0].path = "Installed.json"; },
    "two names in other casing": (_, theme) => { theme.files.push({ ...theme.files[0], path: theme.files[0].path.toUpperCase() }); },
    size: (_, theme) => { theme.files[0].size = 2 * 1024 * 1024; }, "a folder of the record's name": (_, theme) => { theme.files[0].path = "installed.json/a.lua"; },
    "without a word on who maintains it": (_, theme) => { delete theme.maintained; }, "maintained in words": (_, theme) => { theme.maintained = "yes"; },
    "more characters than a text may have": (_, theme) => { theme.description = "\u{1f681}".repeat(201); }, "format true": (value) => { value.format = true; }, "themes no list": (value) => { value.themes = {}; }, contract: (_, theme) => { theme.contract = 2 ** 53; },
    "a name outside ASCII": (_, theme) => { theme.files[0].path = "größe.lua"; }, "a date without its time": (value) => { value.generatedAt = "2026-12-26"; },
    "a fourth picture": (_, theme) => { theme.pictures.push({ ...theme.pictures[0], path: "more.png" }); }, "another picture": (_, theme) => { theme.pictures[0].path = "other.png"; },
    "the record's name further down": (_, theme) => { theme.files[0].path = "a/Installed.json/b.lua"; }, "texts and missing ones": (_, theme) => { theme.suites["snapshot/0.3.0"].missing = ["x"]; }, texts: (_, theme) => { theme.suites["snapshot/0.3.0"].texts.de["@i18n(theme.signal):upper()@"] = 5; } }))
    assert.throws(() => validateThemeIndex(broken(change)), undefined, name);
});

test("themes: a text is as long as its characters", () => {
  const value = JSON.parse(raw); value.themes[2].description = "\u{1f681}".repeat(120);
  assert.equal(validateThemeIndex(value).themes.length, 3);
});

test("themes: the files are checked and carry the pilot's texts before the card is touched", async () => {
  const files = Object.fromEntries((await prepared()).map((file) => [file.path, decoder.decode(file.bytes)]));
  assert.deepEqual(Object.keys(files).sort(), ["configure.lua", "inflight.lua", "init.lua", "postflight.lua", "preflight.lua", "tiles.lua"]);
  assert.match(files["preflight.lua"], /title = "EMPFANG AUSSEN"/); assert.match(files["preflight.lua"], /title = "SPANNUNG"/);
  assert.match(files["configure.lua"], /"Kachel \\"Akku\\""/);
  assert.ok(!Object.values(files).some((text) => text.includes("@i18n")));
  assert.match(decoder.decode((await prepared(byId("demo-gauge"), DE)).find((file) => file.path === "preflight.lua").bytes), /title = "Headspeed", unit = "U\/min"/);
  let site = publishing((path, bytes) => new Response(path.endsWith("tiles.lua") ? bytes.fill(32) : bytes));
  try { await assert.rejects(prepareTheme(base, index, tiles, DE), /File verification failed: tiles.lua/); } finally { site.done(); }
  site = publishing((path, bytes) => path.endsWith("tiles.lua") ? new Response(null, { status: 404 }) : new Response(bytes));
  try { await assert.rejects(prepareTheme(base, index, tiles, DE), ThemesChanged); } finally { site.done(); }
  assert.equal(site.asked.at(-1), base + "themes/" + index.commit + "/demo-tiles/radio/tiles.lua");
  site = publishing((path, bytes) => new Response(path === "/themes.json" ? "{}" : bytes));
  try { await assert.rejects(loadThemeIndex(base), /Invalid list of themes/); } finally { site.done(); }
});

test("themes: hundreds of files come a few at a time, and one that fails ends it", async () => {
  const picture = encoder.encode("a small picture"), before = globalThis.fetch;
  const entry = { size: picture.length, sha256: await sha256(picture) }, many = { ...tiles, files: [...tiles.files, ...Array.from({ length: 394 }, (_, i) => ({ path: "img/" + i + ".png", ...entry }))] };
  let running = 0, most = 0, asked = 0, broken = "";
  globalThis.fetch = async (url) => {
    asked++; most = Math.max(most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 1)); running--;
    const name = new URL(url).pathname.split("/radio/")[1];
    return new Response(name === broken ? "x" : name.endsWith(".png") ? picture : await readFile(new URL("repository/themes/demo-tiles/radio/" + name, here)));
  };
  try {
    const seen = [], files = await prepareTheme(base, index, many, DE, (event) => seen.push(event.done));
    assert.deepEqual(files.map((file) => file.path), many.files.map((file) => file.path)); assert.equal(seen.at(-1), 400); assert.ok(most > 1 && most <= 6, "at a time: " + most);
    const card = await pilotCard();
    await installTheme(card, index, many, DE, files);
    assert.equal((await installedThemes(card)).get("demo-tiles").record.files.length, 400);
    broken = "img/20.png"; asked = 0;
    await assert.rejects(prepareTheme(base, index, many, DE), /File verification failed: img\/20.png/);
    assert.ok(asked < 60, "the others are not asked for any more: " + asked);
    // The second file is gone while the first is still on its way, and that one fails too, later.
    let release, over = false; const held = new Promise((resolve) => { release = resolve; }), events = [];
    globalThis.fetch = async (url) => String(url).endsWith(many.files[1].path) ? new Response(null, { status: 404 }) : (await held, String(url).endsWith(many.files[2].path) ? new Response(await readFile(new URL("repository/themes/demo-tiles/radio/" + many.files[2].path, here))) : new Response("x"));
    const outcome = prepareTheme(base, index, many, DE, (event) => events.push(event.done)).then(() => null, (error) => error).finally(() => { over = true; });
    await new Promise((resolve) => setTimeout(resolve, 20)); assert.ok(!over, "the others are waited for");
    release(); assert.ok(await outcome instanceof ThemesChanged, "the first error counts"); assert.deepEqual(events, [0]);
  } finally { globalThis.fetch = before; }
});

test("themes: the folder is the one RFSuite reads", async () => {
  for (const [files, folder] of [[{}, NEW], [{ "SCRIPTS/TOOLS/rfsuite.user/preferences.lua": "old" }, OLD],
    [{ "SCRIPTS/TOOLS/rfsuite.user/preferences.lua": "old", "SCRIPTS/RFSUITE/user/moved.txt": "moved" }, NEW]]) {
    const card = await pilotCard(files);
    assert.equal(await themesFolder(card) + "/", folder);
    await installTheme(card, index, tiles, DE, await prepared());
    assert.ok(below(card, folder)["demo-tiles/init.lua"]);
    assert.equal((await installedThemes(card)).get("demo-tiles").record.state, "installed");
  }
});

test("themes: installed, updated and removed, and nothing else on the card changes", async () => {
  const card = await pilotCard(), before = contents(card), files = await prepared();
  assert.equal(await themeQuestion(card, "demo-tiles"), null);
  await installTheme(card, index, tiles, DE, files);
  const { "installed.json": record, ...theme } = below(card, NEW + "demo-tiles/");
  assert.deepEqual(theme, Object.fromEntries(files.map((file) => [file.path, decoder.decode(file.bytes)]).sort()));
  // The same bytes as the desktop app writes: its tests hold it to this file too.
  assert.equal(record, (await readFile(new URL("installed.json", here), "utf8")).trimEnd());
  const found = await installedThemes(card);
  assert.deepEqual([...found.keys()], ["mine", "demo-tiles"]); assert.equal(found.get("mine").record, null);
  // An update in another language, without a file the old version had and with a new folder.
  const next = { ...tiles, version: "1.2.0" }, picture = encoder.encode("png");
  const other = [...(await prepared(tiles, EN)).filter((file) => file.path !== "tiles.lua"), { path: "img/a.png", size: 3, sha256: await sha256(picture), bytes: picture }];
  await installTheme(card, index, next, EN, other);
  assert.deepEqual(Object.keys(below(card, NEW + "demo-tiles/")).sort(), [...other.map((file) => file.path), "installed.json"].sort());
  assert.match(below(card, NEW + "demo-tiles/")["preflight.lua"], /SIGNAL QUALITY/);
  await installTheme(card, index, tiles, DE, files);
  assert.equal(await card.kind(NEW + "demo-tiles/img"), null, "an empty folder goes with its files");
  await removeTheme(card, "demo-tiles");
  assert.deepEqual(contents(card), before); assert.equal(await card.kind(NEW + "demo-tiles"), null);
});

test("themes: a pilot's own theme of that name is never replaced without a yes, and never removed", async () => {
  const mine = { [NEW + "Demo-Tiles/init.lua"]: "mine", [NEW + "Demo-Tiles/sub/x.lua"]: "mine too" }, card = await pilotCard(mine), before = contents(card);
  assert.equal(await themeQuestion(card, "demo-tiles"), "own", "in any casing");
  for (const agreed of [undefined, null, "changed"]) await assert.rejects(installTheme(card, index, tiles, DE, await prepared(), agreed), /folder has changed/);
  for (const agreed of [null, "changed", "own"]) await assert.rejects(removeTheme(card, "demo-tiles", agreed), /folder has changed|Refusing to remove/);
  assert.deepEqual(contents(card), before); assert.deepEqual(card.operations, []);
  for (const content of ["", "{", '{"format":1,"state":"installed","id":"other"}']) {
    await card.put(NEW + "Demo-Tiles/installed.json", content);
    assert.equal(await themeQuestion(card, "demo-tiles"), "own", "a record that is none does not make it ours: " + content);
  }
  await installTheme(card, index, tiles, DE, await prepared(), "own");
  assert.equal(await themeQuestion(card, "demo-tiles"), null); assert.ok(!below(card, NEW)["Demo-Tiles/sub/x.lua"]);
  await card.put(NEW + "odd/installed.json/init.lua", "a folder of that name");
  assert.equal((await installedThemes(card)).get("odd").record, null); assert.equal(await themeQuestion(card, "odd"), "own");
});

test("themes: a theme changed or extended by hand is asked about", async () => {
  for (const [path, content] of [["preflight.lua", "changed"], ["notes.txt", "added"], ["sub/a.lua", "added"], ["._notes", "added"], ["notes.crswap", "added"]]) {
    const card = await pilotCard();
    await installTheme(card, index, tiles, DE, await prepared());
    await card.put(NEW + "demo-tiles/" + path, content);
    assert.equal(await themeQuestion(card, "demo-tiles"), "changed", path);
    await assert.rejects(removeTheme(card, "demo-tiles"), /folder has changed/);
    await assert.rejects(installTheme(card, index, tiles, DE, await prepared()), /folder has changed/);
    assert.equal(below(card, NEW + "demo-tiles/")[path], content);
    await removeTheme(card, "demo-tiles", "changed");
    assert.equal(await card.kind(NEW + "demo-tiles"), null);
  }
  const card = await pilotCard();
  await installTheme(card, index, tiles, DE, await prepared());
  for (const name of ["._init.lua", ".DS_Store", "tiles.lua.crswap"]) await card.put(NEW + "demo-tiles/" + name, "system");
  assert.equal(await themeQuestion(card, "demo-tiles"), null, "what macOS and the browser leave is not the pilot's");
  await removeTheme(card, "demo-tiles");
  assert.equal(await card.kind(NEW + "demo-tiles"), null);
});

test("themes: what could not be read again is not written", async () => {
  const card = await pilotCard(), before = contents(card), bytes = new Uint8Array(1024 * 1024), many = [...await prepared(), { path: "big.png", size: bytes.length, sha256: await sha256(bytes), bytes }];
  await assert.rejects(installTheme(card, index, tiles, DE, many), /files are too many or too large/);
  await assert.rejects(installTheme(card, index, tiles, DE, (await prepared()).filter((file) => file.path !== "init.lua")), /files are too many or too large/);
  assert.deepEqual(contents(card), before);
  const record = { format: 1, state: "installed", id: "mine", name: "Mine", version: "1.0.0", commit: index.commit, suite: "x", language: "en", files: [{ path: "init.lua", size: 0, sha256: "0".repeat(64) }] };
  for (const [change, ours] of [[{}, true], [{ commit: undefined }, false], [{ format: true }, false], [{ files: [{ path: "dummy", size: 0, sha256: "0".repeat(64) }] }, false]]) {
    await card.put(NEW + "mine/installed.json", JSON.stringify({ ...record, ...change }));
    assert.equal(!!(await installedThemes(card)).get("mine").record, ours, JSON.stringify(change));
  }
});

test("themes: not while an installation is unfinished, and only on an EdgeTX card", async () => {
  const card = await pilotCard(), bytes = zipFiles(suiteFiles);
  card.fault = (action, path) => { if (path === "WIDGETS/rfsuite/main.lua") throw new Error("cut"); };
  await assert.rejects(installPackage(card, localRelease("edgetx-suite", bytes), bytes), /cut/);
  card.fault = null;
  const before = contents(card);
  await assert.rejects(installTheme(card, index, tiles, DE, await prepared()), /Finish or cancel the existing updater transaction first/);
  assert.deepEqual(contents(card), before);
  await assert.rejects(installTheme(new MemoryCard(), index, tiles, DE, await prepared()), /Select the root of a EdgeTX radio card/);
  await assert.rejects(removeTheme(card, "../../RFSUITE"), /Invalid theme/);
});

test("themes: an update, a resume and a discard of the suite do not touch them", async () => {
  const card = await edgetxCard();
  await card.put("SCRIPTS/RFSUITE/user/moved.txt", "moved");
  await installTheme(card, index, tiles, DE, await prepared());
  await card.put(NEW + "mine/init.lua", "the pilot's own theme");
  const themes = below(card, NEW), bytes = zipFiles(suiteFiles), release = localRelease("edgetx-suite", bytes);
  assert.equal(Object.keys(themes).length, 8);
  await installPackage(card, release, bytes);
  assert.deepEqual(below(card, NEW), themes, "after an update");
  const newer = zipFiles({ ...suiteFiles, "WIDGETS/rfsuite/main.lua": "newer widget!" });
  card.fault = (action, path) => { if (path === "WIDGETS/rfsuite/main.lua" && action === "write") throw new Error("cut"); };
  await assert.rejects(installPackage(card, localRelease("edgetx-suite", newer), newer), /cut/);
  card.fault = null;
  await resumeInstallation(card);
  assert.deepEqual(below(card, NEW), themes, "after a resume");
  card.fault = (action, path) => { if (path === "RFUPDATE/reserve.bin") throw new Error("cut"); };
  await assert.rejects(installPackage(card, release, bytes), /cut/);
  card.fault = null;
  await cancelInstallation(card);
  assert.equal(await card.kind("RFUPDATE"), null); assert.deepEqual(below(card, NEW), themes, "after a discard");
});

/** `work` cut short at each of its card changes; `check` looks at the card then. Returns the number of cuts. */
async function everyCut(start, work, check) {
  for (let cut = 0; ; cut++) {
    const card = await start(); let changes = 0;
    card.fault = () => { if (changes++ === cut) throw new Error("cut"); };
    let ended = true;
    try { await work(card); } catch (error) { assert.match(error.message, /cut/); ended = false; }
    card.fault = null;
    if (ended) { assert.ok(cut > 5, "there was something to cut"); return cut; }
    await check(card, cut);
  }
}
for (const start of [null, "widget.lua", "Widget.lua"]) test("themes, " + (start ? "with " + start : "init.lua alone") + ": cut short at any write, the radio sees a whole theme or none, and installing again finishes it", async () => {
  // Both with a widget.lua, which a dashboard also starts a theme with.
  const widget = async (text) => !start ? [] : [{ path: start, bytes: encoder.encode(text), size: text.length, sha256: await sha256(encoder.encode(text)) }];
  const files = [...await widget("return new"), ...await prepared()], old = [...(await prepared(tiles, EN)).map((file) => file.path === "tiles.lua" ? { ...file, path: "old.lua" } : file), ...await widget("return old one")];
  const whole = (set) => Object.fromEntries(set.map((file) => [file.path, decoder.decode(file.bytes)]).sort());
  const seen = (card) => { const { "installed.json": _record, ...rest } = below(card, NEW + "demo-tiles/"); return rest; };
  const fresh = () => pilotCard(), withOld = async () => { const card = await pilotCard(); await installTheme(card, index, { ...tiles, version: "1.0.0" }, EN, old); return card; };
  const again = async (card, cut) => {
    const now = seen(card);
    const without = (set) => { const { "init.lua": _init, ...rest } = set; return JSON.stringify(rest); };
    if (now["init.lua"] !== undefined) assert.ok([whole(files), whole(old)].some((set) => JSON.stringify(set) === JSON.stringify(now)), "whole or without init.lua, cut " + cut);
    else if (now[start] !== undefined) assert.ok([whole(files), whole(old)].some((set) => without(set) === without(now)), "widget.lua only with all the others, cut " + cut);
    const found = (await installedThemes(card)).get("demo-tiles");
    assert.ok(!found || found.record, "never taken for the pilot's own, cut " + cut);
    if (now["init.lua"] === undefined && found) assert.equal(found.record.state, "installing", "cut " + cut);
    assert.equal(await themeQuestion(card, "demo-tiles"), null, "no question for what the updater left, cut " + cut);
  };
  for (const start of [fresh, withOld]) await everyCut(start, (card) => installTheme(card, index, tiles, DE, files), async (card, cut) => {
    await again(card, cut);
    await installTheme(card, index, tiles, DE, files);
    assert.deepEqual(seen(card), whole(files)); assert.equal((await installedThemes(card)).get("demo-tiles").record.state, "installed");
  });
  await everyCut(withOld, (card) => removeTheme(card, "demo-tiles"), async (card, cut) => {
    await again(card, cut);
    await removeTheme(card, "demo-tiles");
    assert.deepEqual(contents(card), contents(await pilotCard()));
  });
});

for (const mac of [false, true, "first"]) test("themes: through the browser's file access" + (mac ? ", on a FAT card on macOS (" + mac + ")" : ""), async () => {
  const { root } = countingRoot({ "RADIO/radio.yml": "board: tx15\nsemver: 2.12.6\n", "SCRIPTS/RFSUITE/user/preferences.lua": "pilot settings" }, { mac });
  const store = new BrowserCardStore(root), files = await prepared();
  await installTheme(store, index, tiles, DE, files);
  assert.equal((await installedThemes(store)).size, 1); assert.equal(await themeQuestion(store, "demo-tiles"), null);
  await installTheme(store, index, { ...tiles, version: "1.2.0" }, EN, (await prepared(tiles, EN)).filter((file) => file.path !== "tiles.lua"));
  assert.equal(await store.read(NEW + "demo-tiles/tiles.lua"), null);
  await removeTheme(store, "demo-tiles");
  assert.equal(await store.kind(NEW + "demo-tiles"), null); assert.equal((await installedThemes(store)).size, 0);
});

for (const mac of [false, true]) test("themes: cut short at any change the browser makes to the card" + (mac ? " on macOS" : "") + ", between creating a file and filling it too", async () => {
  const files = await prepared(), old = (await prepared(tiles, EN)).filter((file) => file.path !== "tiles.lua");
  for (const installed of [false, true]) for (let cut = 0; ; cut++) {
    let left = Infinity;
    const card = countingRoot({ "RADIO/radio.yml": "board: tx15\nsemver: 2.12.6\n", "SCRIPTS/RFSUITE/user/preferences.lua": "pilot settings" }, { mac, before: () => { if (!left--) throw new DOMException("gone", "NotReadableError"); } });
    const store = new BrowserCardStore(card.root);
    if (installed) await installTheme(store, index, { ...tiles, version: "1.0.0" }, EN, old);
    left = cut;
    let ended = true;
    try { await installTheme(store, index, tiles, DE, files); } catch (error) { assert.equal(error.name, "NotReadableError", String(error)); ended = false; }
    left = Infinity; card.onMac(false); // the card is in another computer now
    if (ended) { assert.ok(cut > 10); break; }
    const next = new BrowserCardStore(card.root), found = (await installedThemes(next)).get("demo-tiles"), entry = await next.read(NEW + "demo-tiles/init.lua");
    assert.ok(!found || found.record, "never taken for the pilot's own, cut " + cut);
    if (!entry?.length && found) assert.equal(found.record.state, "installing", "cut " + cut);
    if (entry?.length) { // a whole theme, the old or the new one
      const whole = async (set) => { for (const file of set) { const bytes = await next.read(NEW + "demo-tiles/" + file.path); if (!bytes || Buffer.compare(bytes, file.bytes)) return false; } return true; };
      assert.ok(await whole(files) || installed && await whole(old), "whole, cut " + cut);
    }
    await installTheme(next, index, tiles, DE, files);
    for (const file of files) assert.deepEqual(await next.read(NEW + "demo-tiles/" + file.path), file.bytes, file.path + ", cut " + cut);
    assert.equal((await installedThemes(next)).get("demo-tiles").record.state, "installed");
    assert.equal(await themeQuestion(next, "demo-tiles"), null, "cut " + cut);
  }
});
