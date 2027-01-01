// The dashboard themes: the list, what a row offers, the texts, and the writer that puts one theme into the
// pilot's user folder, cut short at every write. The desktop app's tests are standalone/test_themes.py.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { BrowserCardStore } from "../dist/app/browser-store.js";
import { sha256 } from "../dist/app/hash.js";
import * as writer from "../dist/app/themes.js";
import { loadThemeIndex, neededRelease, prepareTheme, putTextsIn, suiteOnCard, suiteRelease, themeNews, themeOffer, themePlace, themeSystems, themeTexts, ThemesChanged, validateThemeIndex } from "../dist/app/themes.js";
import { recognise } from "../dist/app/recognise.js";
import { cancelInstallation, installPackage, resumeInstallation } from "../dist/app/transaction.js";
import { countingRoot, edgetxCard, ethosCard, ethosFiles, localRelease, MemoryCard, suiteFiles, zipFiles } from "./fixtures.mjs";

const here = new URL("./themes/", import.meta.url);
const raw = await readFile(new URL("themes.json", here), "utf8");
const index = validateThemeIndex(JSON.parse(raw)), byId = (id) => index.themes.find((theme) => theme.id === id);
const cases = JSON.parse(await readFile(new URL("./theme-cases.json", import.meta.url), "utf8"));
const encoder = new TextEncoder(), decoder = new TextDecoder();
const suiteOf = (tag, language) => ({ ...index.suites.find((suite) => suite.tag === tag), language });
const DE = suiteOf("snapshot/0.3.0", "de"), EN = suiteOf("snapshot/0.3.0", "en"), tiles = byId("demo-tiles");
const base = new URL("https://updater.example/");
const EDGETX = themeSystems.EdgeTX, ETHOS = themeSystems.Ethos;

/** Answers what the page build publishes, from the fixture themes; `asked` holds the addresses. */
function publishing(change = (url, bytes) => new Response(bytes)) {
  const asked = [], before = globalThis.fetch;
  globalThis.fetch = async (url) => {
    asked.push(String(url));
    const path = new URL(url).pathname;
    if (path === "/themes.json" || path === "/themes-ethos.json") return change(path, encoder.encode(raw));
    const [, , commit, id, ...rest] = path.split("/");
    assert.equal(commit, index.commit);
    return change(path, await readFile(new URL("repository/themes/" + id + "/" + rest.join("/"), here)));
  };
  return { asked, done() { globalThis.fetch = before; } };
}
async function prepared(theme = tiles, suite = DE) {
  const site = publishing();
  try { return await prepareTheme(EDGETX, base, index, theme, suite); } finally { site.done(); }
}
const contents = (card) => Object.fromEntries([...card.files.values()].map((file) => [file.path, decoder.decode(file.bytes)]).sort());
const below = (card, folder) => Object.fromEntries(Object.entries(contents(card)).filter(([path]) => path.startsWith(folder)).map(([path, text]) => [path.slice(folder.length), text]));

for (const c of cases.releases) test("themes, the suite on the card: " + c.name, () => assert.deepEqual(suiteRelease(index, c.installed ?? undefined), c.suite));
for (const [system, given] of [[EDGETX, cases], [ETHOS, cases.ethos]]) for (const c of given.cards) test("themes, the files on the card, " + system.name + ": " + c.name, async () => {
  const card = new MemoryCard();
  for (const [path, content] of Object.entries({ ...given.card, ...c.files })) await card.put(path, content);
  assert.deepEqual(suiteRelease(index, suiteOnCard(system, await recognise(card))), c.suite);
});
for (const c of cases.offers) test("themes, a row: " + c.name, () => {
  const theme = c.theme && { ...byId(c.theme), ...c.change };
  const installed = c.installed && { folder: "x", record: c.installed === "own" ? null : c.installed };
  assert.deepEqual(themeOffer(index, theme, c.suite && { ...suiteOf(...c.suite), ...c.suiteChange }, installed), c.offer);
});
for (const c of cases.needed) test("themes, the release one is made for: " + c.name, () => assert.equal(neededRelease({ suites: c.suites.map(([tag, contract, contractFrom]) => ({ tag, contract, ...contractFrom && { contractFrom } })) }, c.contract), c.tag));
for (const c of cases.serving) test("themes, where the texts come from: " + c.name, () => {
  const suites = c.suites.map(([tag, contract, contractFrom]) => ({ tag, contract, ...contractFrom && { contractFrom } }));
  const texts = Object.fromEntries(Object.entries(c.has).map(([tag, all]) => [tag, all === "all" ? { texts: { en: { from: tag } }, partly: [] } : { missing: ["a"] }]));
  assert.equal(themeTexts({ suites }, { contract: c.contract, suites: texts }, { tag: c.on })?.texts?.en.from ?? null, c.from);
});
for (const c of cases.places) test("themes, where one stands: " + c.name, () => assert.deepEqual(themePlace({ action: c.action, remove: c.remove, notes: c.notes ?? [] }, c.tick ?? undefined), c.place));
test("themes, what is ticked stands below the suite", () => {
  for (const { offer } of cases.offers) for (const tick of [undefined, true, false]) { const place = themePlace(offer, tick); assert.ok(place.below || !place.ticked && place.further, JSON.stringify([offer, tick])); }
});
for (const c of cases.news) test("themes, what is new: " + c.name, () => {
  const theme = { ...tiles, ...c.change }, offer = themeOffer(index, theme, DE, c.installed && { folder: "x", record: c.installed });
  const { since, changes } = themeNews(theme, offer, c.installed);
  assert.deepEqual([since, changes.map((change) => change.version)], [c.since, c.versions]);
});
for (const c of cases.texts) test("themes, the texts: " + c.name, () => {
  const put = () => decoder.decode(putTextsIn(encoder.encode(c.source), c.table));
  if (c.result === null) assert.throws(put, /A text of the theme is missing/); else assert.equal(put(), c.result);
});

test("themes: a list that is not what the page build writes is refused", () => {
  const broken = (change) => { const value = JSON.parse(raw); change(value, value.themes[2]); return value; };
  for (const [name, change] of Object.entries({
    format: (value) => { value.format = 2; }, date: (value) => { value.generatedAt = "yesterday"; }, commit: (value) => { value.commit = "../x"; },
    tag: (value) => { value.suites[0].tag = "master"; }, "the oldest contract in words": (value) => { value.suites[0].contractFrom = "1"; }, "the same id twice": (value) => { value.themes.push(value.themes[0]); },
    id: (_, theme) => { theme.id = "../../RFUPDATE"; }, path: (_, theme) => { theme.files[0].path = "../init.lua"; }, digest: (_, theme) => { theme.files[0].sha256 = "x"; },
    "no init.lua": (_, theme) => { theme.files = theme.files.filter((file) => file.path !== "init.lua"); }, "a record of its own": (_, theme) => { theme.files[0].path = "Installed.json"; },
    "two names in other casing": (_, theme) => { theme.files.push({ ...theme.files[0], path: theme.files[0].path.toUpperCase() }); },
    size: (_, theme) => { theme.files[0].size = 2 * 1024 * 1024; }, "a folder of the record's name": (_, theme) => { theme.files[0].path = "installed.json/a.lua"; },
    ...Object.fromEntries(["Installed.json.crswap/a.lua", "init.lua.crswap/a.lua", "._init.lua", "img/._a.png/b.lua", ".DS_Store/a.lua"].map((path) => ["a name written to beside a file, " + path, (_, theme) => { theme.files[0].path = path; }])),
    "without a word on who maintains it": (_, theme) => { delete theme.maintained; }, "maintained in words": (_, theme) => { theme.maintained = "yes"; },
    "more characters than a text may have": (_, theme) => { theme.description = "\u{1f681}".repeat(201); }, "format true": (value) => { value.format = true; }, "themes no list": (value) => { value.themes = {}; }, contract: (_, theme) => { theme.contract = 2 ** 53; },
    "a name outside ASCII": (_, theme) => { theme.files[0].path = "größe.lua"; }, "a date without its time": (value) => { value.generatedAt = "2026-12-26"; },
    "a fourth picture": (_, theme) => { theme.pictures.push({ ...theme.pictures[0], path: "more.png" }); }, "another picture": (_, theme) => { theme.pictures[0].path = "other.png"; },
    "the record's name further down": (_, theme) => { theme.files[0].path = "a/Installed.json/b.lua"; }, "texts and missing ones": (_, theme) => { theme.suites["snapshot/0.3.0"].missing = ["x"]; }, texts: (_, theme) => { theme.suites["snapshot/0.3.0"].texts.de["@i18n(theme.signal):upper()@"] = 5; } }))
    assert.throws(() => validateThemeIndex(broken(change)), undefined, name);
});

test("themes: a list of which nothing can be shown is one all the same", () => {
  for (const change of [{ themes: [] }, { suites: index.suites.map((suite) => ({ ...suite, contract: 0 })) }, { themes: index.themes.filter((theme) => theme.contract > 1) },
    { themes: index.themes.map((theme) => ({ ...theme, suites: Object.fromEntries(Object.keys(theme.suites).map((tag) => [tag, { missing: ["widgets.x"] }])) })) }]) assert.ok(validateThemeIndex({ ...JSON.parse(raw), ...change }));
});

test("themes: a text is as long as its characters", () => {
  const value = JSON.parse(raw); value.themes[2].description = "\u{1f681}".repeat(120);
  assert.equal(validateThemeIndex(value).themes.length, 3);
});

test("themes: a snapshot is not the release of the same number, and a card does not tell them apart", async () => {
  const card = new MemoryCard();
  for (const [path, content] of Object.entries({ ...cases.card, "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 1\nM.MINOR = 0\nM.PATCH = 0\n", "SCRIPTS/RFSUITE/core/build.txt": "0123456789abcdef-1.0.0\n" })) await card.put(path, content);
  const snapshot = suiteOf("snapshot/1.0.0", "de"), files = await prepared(tiles, snapshot);
  await writer.installTheme(EDGETX, card, index, tiles, snapshot, files, null);
  assert.equal((await writer.installedThemes(EDGETX, card)).get("demo-tiles").record.suite, "snapshot/1.0.0");
  await assert.rejects(writer.installTheme(EDGETX, card, index, tiles, suiteOf("snapshot/0.3.0", "de"), files, await writer.themeQuestion(EDGETX, card, "demo-tiles")), /RFSuite on the card has changed/);
});

test("themes: on a development build a theme is installed by the contract the card names, and not once that has changed", async () => {
  const api = "SCRIPTS/RFSUITE/core/widgets/dashboard/theme_api.lua", card = new MemoryCard(), version = "0.3.0-master-0123456789ab";
  for (const [path, content] of Object.entries({ ...cases.card, "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 0\n", "SCRIPTS/RFSUITE/core/build.txt": "0123456789abcdef-" + version, [api]: "local CONTRACT = 1\n" })) await card.put(path, content);
  const build = suiteRelease(index, suiteOnCard(EDGETX, await recognise(card))), files = await prepared(tiles, build);
  assert.deepEqual(build, { tag: null, version, contract: 1, language: "de" });
  await writer.installTheme(EDGETX, card, index, tiles, build, files, null);
  const { record } = (await writer.installedThemes(EDGETX, card)).get("demo-tiles");
  assert.deepEqual([record.state, record.suite, record.language], ["installed", version, "de"]);
  assert.deepEqual([themeOffer(index, tiles, build, { folder: "demo-tiles", record })].map(({ state, action, notes }) => [state, action, notes]), [["current", null, []]]);
  const again = async () => writer.installTheme(EDGETX, card, index, tiles, build, files, await writer.themeQuestion(EDGETX, card, "demo-tiles"));
  for (const text of ["local CONTRACT = 2\n", "return {}\n"]) { await card.put(api, text); await assert.rejects(again(), /RFSuite on the card has changed/); }
  // The main branch's texts, where no release serves the theme; and none at all: nothing is fetched or written.
  const main = { ...tiles, contract: 2, tested: [], suites: { ...tiles.suites, master: { texts: { en: Object.fromEntries(Object.keys(tiles.suites["snapshot/0.3.0"].texts.en).map((marker) => [marker, "MAIN"])) }, partly: [] } } };
  const on = { ...build, contract: 2 }, text = decoder.decode((await prepared(main, on)).find((file) => file.path === "preflight.lua").bytes);
  assert.match(text, /title = "MAIN"/); assert.doesNotMatch(text, /EMPFANG|SPANNUNG/);
  await assert.rejects(prepareTheme(EDGETX, base, index, { ...main, suites: tiles.suites }, on), /A text of the theme is missing/);
});

test("themes: a word on a theme that is not as expected counts as not there, and the list stays", () => {
  const words = (change) => { const value = JSON.parse(raw); Object.assign(value.themes[2], change); const { about, changes } = validateThemeIndex(value).themes[2]; return [about, changes]; };
  const { about: said, changes: listed } = JSON.parse(raw).themes[2]; // as the build wrote them
  assert.deepEqual(words({}), [said, listed]); assert.equal(listed.length, 4);
  assert.deepEqual(words({ about: "\u{1f681}".repeat(3000), changes: [{ version: "1.0.0", text: "\u{1f681}".repeat(1000) }] }).map((one) => one.length), [6000, 1]);
  for (const about of [5, null, "", { en: "x" }, "x".repeat(3001)]) assert.deepEqual(words({ about }), [undefined, tiles.changes]);
  for (const changes of [5, null, { "1.0.0": "x" }, ["x"], [{ version: "1.0.0" }], [{ version: "1.0.0", text: { en: "x" } }], [...tiles.changes, { version: 1, text: "x" }]]) assert.deepEqual(words({ changes }), [tiles.about, undefined]);
});

test("themes: the files are checked and carry the pilot's texts before the card is touched", async () => {
  const files = Object.fromEntries((await prepared()).map((file) => [file.path, decoder.decode(file.bytes)]));
  assert.deepEqual(Object.keys(files).sort(), ["configure.lua", "inflight.lua", "init.lua", "postflight.lua", "preflight.lua", "tiles.lua"]);
  assert.match(files["preflight.lua"], /title = "EMPFANG AUSSEN"/); assert.match(files["preflight.lua"], /title = "SPANNUNG"/);
  assert.match(files["configure.lua"], /"Kachel \\"Akku\\""/);
  assert.ok(!Object.values(files).some((text) => text.includes("@i18n")));
  assert.match(decoder.decode((await prepared(byId("demo-gauge"), DE)).find((file) => file.path === "preflight.lua").bytes), /title = "Headspeed", unit = "U\/min"/);
  let site = publishing((path, bytes) => new Response(path.endsWith("tiles.lua") ? bytes.fill(32) : bytes));
  try { await assert.rejects(prepareTheme(EDGETX, base, index, tiles, DE), /File verification failed: tiles.lua/); } finally { site.done(); }
  site = publishing((path, bytes) => path.endsWith("tiles.lua") ? new Response(null, { status: 404 }) : new Response(bytes));
  try { await assert.rejects(prepareTheme(EDGETX, base, index, tiles, DE), ThemesChanged); } finally { site.done(); }
  assert.equal(site.asked.at(-1), base + "themes/" + index.commit + "/demo-tiles/radio/tiles.lua");
  site = publishing((path, bytes) => new Response(path === "/themes.json" ? "{}" : bytes));
  try { await assert.rejects(loadThemeIndex(EDGETX, base), /Invalid list of themes/); } finally { site.done(); }
  // The two suites have each a list and files of their own.
  site = publishing();
  try { await loadThemeIndex(ETHOS, base); await prepareTheme(ETHOS, base, index, tiles, DE); } finally { site.done(); }
  assert.equal(site.asked[0], base + "themes-ethos.json"); assert.ok(site.asked.length > 6 && site.asked.slice(1).every((url) => url.startsWith(base + "themes-ethos/" + index.commit + "/demo-tiles/radio/")));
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

/** The writer on a card of each system. `NEW`: the folder of the pilot's themes; `entry`: the file that starts the suite,
 * the last one of its package `packed`; `others`: what makes the suite on the card another one than the themes are for. */
function writing(system, { NEW, marks, settings, SUITE, speak, packed, entry, others }) {
  const on = "themes on " + system.name + ": ", pilotFiles = { ...marks, ...settings, ...SUITE("de") };
  const { installTheme: install, removeTheme: remove } = writer;
  const themesFolder = (card) => writer.themesFolder(system, card), installedThemes = (card) => writer.installedThemes(system, card), themeQuestion = (card, ...asked) => writer.themeQuestion(system, card, ...asked);
  /** What a pilot agrees to who has seen no question: nothing, where there is one. */
  const unasked = async (card, id) => { const question = await themeQuestion(card, id).catch(() => null); return question?.kind ? null : question; };
  const installTheme = async (card, list, theme, suite, files, agreed) => install(system, card, list, theme, suite, files, agreed === undefined ? await unasked(card, theme.id) : agreed);
  const removeTheme = async (card, id, agreed) => remove(system, card, id, agreed === undefined ? await unasked(card, id) : agreed);
  /** An installation on a card whose suite is the one the theme was prepared for. */
  async function installOn(card, theme, suite, files, agreed) {
    const fault = card.fault, operations = [...card.operations]; card.fault = null;
    if (suiteOnCard(system, await recognise(card))?.language !== suite.language) await speak(card, suite.language);
    card.fault = fault; card.operations = operations;
    await installTheme(card, index, theme, suite, files, agreed);
  }
  const kindOf = async (card, id) => (await themeQuestion(card, id))?.kind ?? null;
  async function pilotCard(files = {}) {
    const card = new MemoryCard();
    for (const [path, content] of Object.entries({ ...pilotFiles, [NEW + "mine/init.lua"]: "the pilot's own theme", ...files })) if (content !== null) await card.put(path, content);
    card.operations = [];
    return card;
  }

  test(on + "hundreds of files come a few at a time, and one that fails ends it", async () => {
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
      const seen = [], files = await prepareTheme(system, base, index, many, DE, (event) => seen.push(event.done));
      assert.deepEqual(files.map((file) => file.path), many.files.map((file) => file.path)); assert.equal(seen.at(-1), 400); assert.ok(most > 1 && most <= 6, "at a time: " + most);
      const card = await pilotCard();
      await installTheme(card, index, many, DE, files);
      assert.equal((await installedThemes(card)).get("demo-tiles").record.files.length, 400);
      broken = "img/20.png"; asked = 0;
      await assert.rejects(prepareTheme(system, base, index, many, DE), /File verification failed: img\/20.png/);
      assert.ok(asked < 60, "the others are not asked for any more: " + asked);
      // The second file is gone while the first is still on its way, and that one fails too, later.
      let release, over = false; const held = new Promise((resolve) => { release = resolve; }), events = [];
      globalThis.fetch = async (url) => String(url).endsWith(many.files[1].path) ? new Response(null, { status: 404 }) : (await held, String(url).endsWith(many.files[2].path) ? new Response(await readFile(new URL("repository/themes/demo-tiles/radio/" + many.files[2].path, here))) : new Response("x"));
      const outcome = prepareTheme(system, base, index, many, DE, (event) => events.push(event.done)).then(() => null, (error) => error).finally(() => { over = true; });
      await new Promise((resolve) => setTimeout(resolve, 20)); assert.ok(!over, "the others are waited for");
      release(); assert.ok(await outcome instanceof ThemesChanged, "the first error counts"); assert.deepEqual(events, [0]);
    } finally { globalThis.fetch = before; }
  });

  test(on + "the folder is the one RFSuite reads", async () => {
    for (const [files, folder] of system === ETHOS ? [[{}, NEW], [{ "SCRIPTS/TOOLS/rfsuite.user/preferences.lua": "no matter on this system" }, NEW]] : [[{}, NEW], [{ "SCRIPTS/TOOLS/rfsuite.user/preferences.lua": "old" }, OLD],
      [{ "SCRIPTS/TOOLS/rfsuite.user/preferences.lua": "old", "SCRIPTS/RFSUITE/user/moved.txt": "moved" }, NEW]]) {
      const card = await pilotCard(files);
      assert.equal(await themesFolder(card) + "/", folder);
      await installOn(card, tiles, DE, await prepared());
      assert.ok(below(card, folder)["demo-tiles/init.lua"]);
      assert.equal((await installedThemes(card)).get("demo-tiles").record.state, "installed");
    }
  });

  test(on + "installed, updated and removed, and nothing else on the card changes", async () => {
    const card = await pilotCard(), before = contents(card), files = await prepared();
    assert.equal(await kindOf(card, "demo-tiles"), null);
    await installOn(card, tiles, DE, files);
    const { "installed.json": record, ...theme } = below(card, NEW + "demo-tiles/");
    assert.deepEqual(theme, Object.fromEntries(files.map((file) => [file.path, decoder.decode(file.bytes)]).sort()));
    // The same bytes as the desktop app writes: its tests hold it to this file too.
    assert.equal(record, (await readFile(new URL("installed.json", here), "utf8")).trimEnd());
    const found = await installedThemes(card);
    assert.deepEqual([...found.keys()], ["mine", "demo-tiles"]); assert.equal(found.get("mine").record, null);
    // An update in another language, without a file the old version had and with a new folder.
    const next = { ...tiles, version: "1.2.0" }, picture = encoder.encode("png");
    const other = [...(await prepared(tiles, EN)).filter((file) => file.path !== "tiles.lua"), { path: "img/a.png", size: 3, sha256: await sha256(picture), bytes: picture }];
    await installOn(card, next, EN, other);
    assert.deepEqual(Object.keys(below(card, NEW + "demo-tiles/")).sort(), [...other.map((file) => file.path), "installed.json"].sort());
    assert.match(below(card, NEW + "demo-tiles/")["preflight.lua"], /SIGNAL QUALITY/);
    await installOn(card, tiles, DE, files);
    assert.equal(await card.kind(NEW + "demo-tiles/img"), null, "an empty folder goes with its files");
    await removeTheme(card, "demo-tiles");
    assert.deepEqual(contents(card), before); assert.equal(await card.kind(NEW + "demo-tiles"), null);
  });

  test(on + "a pilot's own theme of that name is never replaced without a yes, and never removed", async () => {
    const mine = { [NEW + "Demo-Tiles/init.lua"]: "mine", [NEW + "Demo-Tiles/sub/x.lua"]: "mine too" }, card = await pilotCard(mine), before = contents(card);
    assert.equal(await kindOf(card, "demo-tiles"), "own", "in any casing");
    const own = await themeQuestion(card, "demo-tiles"), another = { ...own, state: "0".repeat(64) };
    for (const agreed of [undefined, null, another]) await assert.rejects(installOn(card, tiles, DE, await prepared(), agreed), /folder has changed/);
    for (const agreed of [null, { ...another, kind: "changed" }, own]) await assert.rejects(removeTheme(card, "demo-tiles", agreed), /folder has changed|Refusing to remove/);
    assert.deepEqual(contents(card), before); assert.deepEqual(card.operations, []);
    for (const content of ["", "{", '{"format":1,"state":"installed","id":"other"}']) {
      await card.put(NEW + "Demo-Tiles/installed.json", content);
      assert.equal(await kindOf(card, "demo-tiles"), "own", "a record that is none does not make it ours: " + content);
    }
    // The yes was for what was there then: a file that came, changed or went since is asked about again.
    const seen = await themeQuestion(card, "demo-tiles");
    for (const change of [() => card.put(NEW + "Demo-Tiles/new.lua", "came"), () => card.put(NEW + "Demo-Tiles/init.lua", "mime"), () => card.remove(NEW + "Demo-Tiles/sub/x.lua")]) {
      const kept = contents(card);
      await change(); const now = contents(card);
      await assert.rejects(installOn(card, tiles, DE, await prepared(), seen), /folder has changed/);
      assert.deepEqual(contents(card), now);
      for (const path of Object.keys(now)) if (!(path in kept)) await card.remove(path);
      for (const [path, content] of Object.entries(kept)) await card.put(path, content);
    }
    await card.put(NEW + "Demo-Tiles/._init.lua", "macOS put it there meanwhile");
    await installOn(card, tiles, DE, await prepared(), seen);
    assert.equal(await kindOf(card, "demo-tiles"), null); assert.ok(!below(card, NEW)["Demo-Tiles/sub/x.lua"]);
    await card.put(NEW + "odd/installed.json/init.lua", "a folder of that name");
    assert.equal((await installedThemes(card)).get("odd").record, null); assert.equal(await kindOf(card, "odd"), "own");
  });

  test(on + "a theme changed or extended by hand is asked about", async () => {
    for (const [path, content] of [["preflight.lua", "changed"], ["notes.txt", "added"], ["sub/a.lua", "added"], ["._notes", "added"], ["notes.crswap", "added"], ["preflight.lua", null]]) {
      const card = await pilotCard();
      await installOn(card, tiles, DE, await prepared());
      if (content === null) await card.remove(NEW + "demo-tiles/" + path); else await card.put(NEW + "demo-tiles/" + path, content);
      assert.equal(await kindOf(card, "demo-tiles"), "changed", path);
      await assert.rejects(removeTheme(card, "demo-tiles"), /folder has changed/);
      await assert.rejects(installOn(card, tiles, DE, await prepared()), /folder has changed/);
      assert.equal(below(card, NEW + "demo-tiles/")[path], content ?? undefined);
      await removeTheme(card, "demo-tiles", await themeQuestion(card, "demo-tiles"));
      assert.equal(await card.kind(NEW + "demo-tiles"), null);
    }
    const card = await pilotCard();
    await installOn(card, tiles, DE, await prepared());
    for (const name of ["._init.lua", ".DS_Store", "tiles.lua.crswap"]) await card.put(NEW + "demo-tiles/" + name, "system");
    assert.equal(await kindOf(card, "demo-tiles"), null, "what macOS and the browser leave is not the pilot's");
    await removeTheme(card, "demo-tiles");
    assert.equal(await card.kind(NEW + "demo-tiles"), null);
  });

  test(on + "what the pilot puts beside an unfinished theme is asked about, what the updater left is not", async () => {
    const old = (await prepared(tiles, EN)).map((file) => file.path === "tiles.lua" ? { ...file, path: "old.lua" } : file), files = await prepared();
    const cutAt = async (name) => {
      const card = await pilotCard();
      await installOn(card, { ...tiles, version: "1.0.0" }, EN, old); await speak(card, "de");
      card.fault = (action, path) => { if (path.endsWith(name)) throw new Error("cut"); };
      await assert.rejects(installTheme(card, index, tiles, DE, files), /cut/); card.fault = null;
      return card;
    };
    for (const name of ["old.lua", "tiles.lua"]) { // files of the old version still there, and some of the new one
      const card = await cutAt(name);
      assert.equal(await kindOf(card, "demo-tiles"), null, name);
      await card.put(NEW + "demo-tiles/tiles.lua", ""); assert.equal(await kindOf(card, "demo-tiles"), null, "made and not filled");
      await card.put(NEW + "demo-tiles/._gone.lua", "x"); assert.equal(await kindOf(card, "demo-tiles"), "changed"); await card.remove(NEW + "demo-tiles/._gone.lua");
      await card.put(NEW + "demo-tiles/._init.lua", "left by macOS, on another computer"); if (name === "old.lua") assert.equal(await card.kind(NEW + "demo-tiles/init.lua"), null);
      assert.equal(await kindOf(card, "demo-tiles"), null, "of a file that is gone for now");
      await card.put(NEW + "demo-tiles/empty.txt", ""); assert.equal(await kindOf(card, "demo-tiles"), "changed", "an empty file of the pilot's"); await card.remove(NEW + "demo-tiles/empty.txt");
      await card.put(NEW + "demo-tiles/notes.txt", "the pilot's");
      for (const work of [() => installTheme(card, index, tiles, DE, files), () => removeTheme(card, "demo-tiles")]) await assert.rejects(work(), /folder has changed/);
      assert.equal(below(card, NEW + "demo-tiles/")["notes.txt"], "the pilot's");
      await installTheme(card, index, tiles, DE, files, await themeQuestion(card, "demo-tiles"));
      assert.deepEqual(Object.keys(below(card, NEW + "demo-tiles/")).sort(), [...files.map((file) => file.path), "installed.json"].sort());
      assert.equal(JSON.parse(below(card, NEW + "demo-tiles/")["installed.json"]).before, undefined);
    }
  });

  test(on + "what the pilot agreed to lose is not asked about again after a cut, and repeated cuts do not add up", async () => {
    const files = await prepared(), cut = async (card, theme) => { // right after the record
      card.fault = (action, path) => { if (!path.endsWith("installed.json")) throw new Error("cut"); };
      await assert.rejects(installTheme(card, index, theme, DE, files, await themeQuestion(card, "demo-tiles")), /cut/); card.fault = null;
      return JSON.parse(below(card, NEW + "demo-tiles/")["installed.json"]);
    };
    const mine = await pilotCard({ [NEW + "demo-tiles/init.lua"]: "mine", [NEW + "demo-tiles/a.lua"]: "mine too" });
    assert.deepEqual((await cut(mine, tiles)).before.map((file) => file.path), ["a.lua", "init.lua"]); assert.equal(await kindOf(mine, "demo-tiles"), null);
    const changed = await pilotCard(); await installTheme(changed, index, tiles, DE, files); await changed.put(NEW + "demo-tiles/tiles.lua", "changed");
    for (const version of ["2.0.0", "3.0.0", "4.0.0"]) {
      const record = await cut(changed, { ...tiles, version });
      assert.deepEqual([record.version, record.before.map((file) => file.path)], [version, ["tiles.lua"]]); assert.equal(await kindOf(changed, "demo-tiles"), null);
    }
    await removeTheme(changed, "demo-tiles"); assert.equal(await changed.kind(NEW + "demo-tiles"), null);
    // More than a record can hold: then without it, and the pilot is asked again.
    const large = await pilotCard(Object.fromEntries(Array.from({ length: 401 }, (_, at) => [NEW + "demo-tiles/" + "x".repeat(180) + at + ".lua", "x" + at])));
    for (let at = 401; at < 1500; at++) await large.put(NEW + "demo-tiles/" + "x".repeat(180) + at + ".lua", "x" + at);
    assert.equal((await cut(large, tiles)).before, undefined); assert.equal(await kindOf(large, "demo-tiles"), "changed");
  });

  test(on + "a yes ends when the reason for the question is gone, and a suite that cannot be read is none", async () => {
    const card = await pilotCard(), files = await prepared(), text = decoder.decode(files.find((file) => file.path === "preflight.lua").bytes);
    await installTheme(card, index, tiles, DE, files); await card.put(NEW + "demo-tiles/preflight.lua", "changed");
    const asked = await themeQuestion(card, "demo-tiles");
    await card.put(NEW + "demo-tiles/preflight.lua", text);
    await assert.rejects(removeTheme(card, "demo-tiles", asked), /folder has changed/); assert.ok(await card.kind(NEW + "demo-tiles/init.lua"));
    const mine = await pilotCard({ [NEW + "demo-tiles/init.lua"]: "mine", [NEW + "demo-tiles/init.lua.crswap"]: "mine too" }), seen = await themeQuestion(mine, "demo-tiles");
    await mine.put(NEW + "demo-tiles/init.lua.crswap", "changed since");
    await assert.rejects(installTheme(mine, index, tiles, DE, files, seen), /folder has changed/, "no writer of ours was there");
    const blind = await pilotCard(), plain = blind.read.bind(blind);
    if (system === EDGETX) blind.read = async (path) => { if (path === LOCALE) throw new DOMException("bad sector", "NotReadableError"); return plain(path); };
    else await blind.put(AUDIO + "/fr/beep.wav", "beep"); // two languages beside English: nobody knows which it is
    await assert.rejects(installTheme(blind, index, tiles, EN, await prepared(tiles, EN)), /Not everything about RFSuite on the card could be read/);
  });

  test(on + "a yes is for the installation the pilot was shown", async () => {
    const card = await pilotCard(), files = await prepared(), shown = async () => (await installedThemes(card)).get("demo-tiles")?.record ?? null;
    const nothing = await shown();
    await installTheme(card, index, { ...tiles, version: "1.0.0" }, DE, files);
    await assert.rejects(themeQuestion(card, "demo-tiles", nothing), /folder has changed/, "there was none when the pilot looked");
    const first = await shown(), asked = await themeQuestion(card, "demo-tiles", first);
    assert.equal(asked.kind, null, "nothing to warn of");
    await installTheme(card, index, tiles, DE, files); // by another updater, as whole as the one before
    const before = contents(card);
    await assert.rejects(themeQuestion(card, "demo-tiles", first), /folder has changed/, "not the one on the page");
    for (const agreed of [asked, null]) {
      await assert.rejects(removeTheme(card, "demo-tiles", agreed), /folder has changed/);
      await assert.rejects(installTheme(card, index, { ...tiles, version: "2.0.0" }, DE, files, agreed), /folder has changed/);
    }
    assert.deepEqual(contents(card), before);
    // It ends between any two reads of the question: refused at once, or the yes is not for the new one.
    const now = await shown(), theirs = before[NEW + "demo-tiles/installed.json"].replace("1.1.0", "9.9.9"), read = card.read.bind(card);
    for (let at = 1; ; at++) {
      let reads = 0;
      card.read = async (path) => { if (++reads === at) await card.put(NEW + "demo-tiles/installed.json", theirs); return read(path); };
      const agreed = await themeQuestion(card, "demo-tiles", now).catch((error) => error); card.read = read;
      if (reads < at) { assert.ok(at > 3, "there was something in between"); break; }
      if (agreed instanceof Error) assert.match(agreed.message, /folder has changed/);
      else await assert.rejects(removeTheme(card, "demo-tiles", agreed), /folder has changed/, "read " + at);
      assert.equal(below(card, NEW + "demo-tiles/")["installed.json"], theirs);
      await card.put(NEW + "demo-tiles/installed.json", before[NEW + "demo-tiles/installed.json"]);
    }
    const last = await themeQuestion(card, "demo-tiles", await shown());
    await removeTheme(card, "demo-tiles", last);
    await assert.rejects(installTheme(card, index, tiles, DE, files, last), /folder has changed/, "it is gone meanwhile");
    assert.equal(await card.kind(NEW + "demo-tiles"), null);
  });

  test(on + "two folders of one name in other casing are told, not mixed up", async () => {
    const { root } = countingRoot({ ...marks, [NEW + "demo-tiles/init.lua"]: "one", [NEW + "Demo-Tiles/init.lua"]: "two" }, { sensitive: true });
    await assert.rejects(installedThemes(new BrowserCardStore(root)), /Ambiguous casing: Demo-Tiles/);
  });

  test(on + "what could not be read again is not written", async () => {
    const card = await pilotCard(), before = contents(card), bytes = new Uint8Array(1024 * 1024), many = [...await prepared(), { path: "big.png", size: bytes.length, sha256: await sha256(bytes), bytes }];
    await assert.rejects(installOn(card, tiles, DE, many), /files are too many or too large/);
    await assert.rejects(installOn(card, tiles, DE, (await prepared()).filter((file) => file.path !== "init.lua")), /files are too many or too large/);
    assert.deepEqual(contents(card), before);
    const record = { format: 1, state: "installed", id: "mine", name: "Mine", version: "1.0.0", commit: index.commit, suite: "x", language: "en", files: [{ path: "init.lua", size: 0, sha256: "0".repeat(64) }] };
    for (const [change, ours] of [[{}, true], [{ commit: undefined }, false], [{ format: true }, false], [{ files: [{ path: "dummy", size: 0, sha256: "0".repeat(64) }] }, false]]) {
      await card.put(NEW + "mine/installed.json", JSON.stringify({ ...record, ...change }));
      assert.equal(!!(await installedThemes(card)).get("mine").record, ours, JSON.stringify(change));
    }
  });

  test(on + "not while an installation is unfinished, and only on a card of their system", async () => {
    const card = await pilotCard(), bytes = zipFiles(packed);
    card.fault = (action, path) => { if (path === entry) throw new Error("cut"); };
    await assert.rejects(installPackage(card, localRelease(system.suite, bytes), bytes), /cut/);
    card.fault = null;
    const before = contents(card);
    await assert.rejects(installTheme(card, index, tiles, DE, await prepared()), /Finish or cancel the existing updater transaction first/);
    assert.deepEqual(contents(card), before);
    await assert.rejects(installTheme(new MemoryCard(), index, tiles, DE, await prepared()), new RegExp("Select the root of a " + system.name + " radio card"));
    const other = system === ETHOS ? await edgetxCard() : await ethosCard(), untouched = contents(other);
    await assert.rejects(installTheme(other, index, tiles, DE, await prepared()), new RegExp("Select the root of a " + system.name + " radio card")); assert.deepEqual(contents(other), untouched);
    await assert.rejects(removeTheme(card, "../../RFSUITE"), /Invalid theme/);
  });

  test(on + "an update, a resume and a discard of the suite do not touch them", async () => {
    const card = system === ETHOS ? await ethosCard() : await edgetxCard();
    for (const [path, content] of Object.entries({ ...system === EDGETX && { "SCRIPTS/RFSUITE/user/moved.txt": "moved" }, ...SUITE("de") })) await card.put(path, content);
    await installOn(card, tiles, DE, await prepared());
    await card.put(NEW + "mine/init.lua", "the pilot's own theme");
    const themes = below(card, NEW), bytes = zipFiles(packed), release = localRelease(system.suite, bytes);
    assert.equal(Object.keys(themes).length, 8);
    await installPackage(card, release, bytes);
    assert.deepEqual(below(card, NEW), themes, "after an update");
    const newer = zipFiles({ ...packed, [system === ETHOS ? "main.lua" : entry]: packed[system === ETHOS ? "main.lua" : entry] + " -- newer" });
    card.fault = (action, path) => { if (path === entry && action === "write") throw new Error("cut"); };
    await assert.rejects(installPackage(card, localRelease(system.suite, newer), newer), /cut/);
    card.fault = null;
    await resumeInstallation(card);
    assert.deepEqual(below(card, NEW), themes, "after a resume");
    card.fault = (action, path) => { if (path === "RFUPDATE/reserve.bin") throw new Error("cut"); };
    await assert.rejects(installPackage(card, release, bytes), /cut/);
    card.fault = null;
    await cancelInstallation(card);
    assert.equal(await card.kind("RFUPDATE"), null); assert.deepEqual(below(card, NEW), themes, "after a discard");
  });

  for (const start of [null, "widget.lua", "Widget.lua"]) test(on + (start ? "with " + start : "init.lua alone") + ": cut short at any write, the radio sees a whole theme or none, and installing again finishes it", async () => {
    // Both with a widget.lua, which a dashboard also starts a theme with.
    const widget = async (text) => !start ? [] : [{ path: start, bytes: encoder.encode(text), size: text.length, sha256: await sha256(encoder.encode(text)) }];
    const files = [...await widget("return new"), ...await prepared()], old = [...(await prepared(tiles, EN)).map((file) => file.path === "tiles.lua" ? { ...file, path: "old.lua" } : file), ...await widget("return old one")];
    const whole = (set) => Object.fromEntries(set.map((file) => [file.path, decoder.decode(file.bytes)]).sort());
    const seen = (card) => { const { "installed.json": _record, ...rest } = below(card, NEW + "demo-tiles/"); return rest; };
    const fresh = () => pilotCard(), withOld = async () => { const card = await pilotCard(); await installOn(card, { ...tiles, version: "1.0.0" }, EN, old); await speak(card, "de"); return card; };
    const again = async (card, cut) => {
      const now = seen(card);
      const without = (set) => { const { "init.lua": _init, ...rest } = set; return JSON.stringify(rest); };
      if (now["init.lua"] !== undefined) assert.ok([whole(files), whole(old)].some((set) => JSON.stringify(set) === JSON.stringify(now)), "whole or without init.lua, cut " + cut);
      else if (now[start] !== undefined) assert.ok([whole(files), whole(old)].some((set) => without(set) === without(now)), "widget.lua only with all the others, cut " + cut);
      const found = (await installedThemes(card)).get("demo-tiles");
      assert.ok(!found || found.record, "never taken for the pilot's own, cut " + cut);
      if (now["init.lua"] === undefined && found) assert.equal(found.record.state, "installing", "cut " + cut);
      assert.equal(await kindOf(card, "demo-tiles"), null, "no question for what the updater left, cut " + cut);
    };
    for (const start of [fresh, withOld]) await everyCut(start, (card) => installOn(card, tiles, DE, files), async (card, cut) => {
      await again(card, cut);
      await installOn(card, tiles, DE, files);
      assert.deepEqual(seen(card), whole(files)); assert.equal((await installedThemes(card)).get("demo-tiles").record.state, "installed");
    });
    await everyCut(withOld, (card) => removeTheme(card, "demo-tiles"), async (card, cut) => {
      await again(card, cut);
      await removeTheme(card, "demo-tiles");
      assert.deepEqual(contents(card), contents(await pilotCard()));
    });
  });

  test(on + "not for another suite than the one that is on the card when it is written", async () => {
    for (const [name, files] of Object.entries(others)) {
      const card = await pilotCard(files), before = contents(card);
      await assert.rejects(installTheme(card, index, tiles, DE, await prepared()), /RFSuite on the card has changed/, name);
      assert.deepEqual(contents(card), before);
    }
    const card = await pilotCard();
    await installTheme(card, index, tiles, DE, await prepared()); await speak(card, "en");
    await removeTheme(card, "demo-tiles");
    assert.equal(await card.kind(NEW + "demo-tiles"), null, "a removal does not ask for the suite");
  });

  for (const mac of [false, true, "first"]) test(on + "through the browser's file access" + (mac ? ", on a FAT card on macOS (" + mac + ")" : ""), async () => {
    const { root } = countingRoot(pilotFiles, { mac });
    const store = new BrowserCardStore(root), files = await prepared();
    await installTheme(store, index, tiles, DE, files);
    assert.equal((await installedThemes(store)).size, 1); assert.equal(await kindOf(store, "demo-tiles"), null);
    await speak(store, "en");
    await installTheme(store, index, { ...tiles, version: "1.2.0" }, EN, (await prepared(tiles, EN)).filter((file) => file.path !== "tiles.lua"));
    assert.equal(await store.read(NEW + "demo-tiles/tiles.lua"), null);
    await removeTheme(store, "demo-tiles");
    assert.equal(await store.kind(NEW + "demo-tiles"), null); assert.equal((await installedThemes(store)).size, 0);
  });

  for (const mac of [false, true]) test(on + "cut short at any change the browser makes to the card" + (mac ? " on macOS" : "") + ", between creating a file and filling it too", async () => {
    const files = await prepared(), old = (await prepared(tiles, EN)).filter((file) => file.path !== "tiles.lua");
    for (const installed of [false, true]) for (let cut = 0; ; cut++) {
      let left = Infinity;
      const card = countingRoot(pilotFiles, { mac, before: () => { if (!left--) throw new DOMException("gone", "NotReadableError"); } });
      const store = new BrowserCardStore(card.root);
      if (installed) {
        await speak(store, "en"); await installTheme(store, index, { ...tiles, version: "1.0.0" }, EN, old);
        await speak(store, "de");
      }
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
      assert.equal(await kindOf(next, "demo-tiles"), null, "cut " + cut);
    }
  });
}

const LOCALE = "SCRIPTS/RFSUITE/core/lib/system_locale.lua", OLD = "SCRIPTS/TOOLS/rfsuite.user/dashboard/", AUDIO = "scripts/rfsuite/audio";
const baked = (language) => 'local BAKED = "' + language + '"';
writing(EDGETX, {
  NEW: "SCRIPTS/RFSUITE/user/dashboard/", marks: { "RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n", "MODELS/model.yml": "pilot model" }, settings: { "SCRIPTS/RFSUITE/user/preferences.lua": "pilot settings" },
  SUITE: (language) => ({ "SCRIPTS/TOOLS/rfsuite.lua": "/SCRIPTS/RFSUITE/core", "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 0\n", [LOCALE]: baked(language) }),
  speak: (card, language) => card.write(LOCALE, encoder.encode(baked(language))),
  packed: suiteFiles, entry: "WIDGETS/rfsuite/main.lua",
  others: { "another language": { [LOCALE]: baked("en") }, "another version": { "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 1\nM.MINOR = 0\nM.PATCH = 0\n" },
    "built from source": { "SCRIPTS/RFSUITE/core/build.txt": "0123456789abcdef-0.3.0-master-0123456789ab" } }
});
writing(ETHOS, {
  NEW: "scripts/rfsuite.user/dashboard/", marks: { "sdcard.cpuid": "marker", "radio.bin": "radio", "models/model.bin": "pilot model" }, settings: { "scripts/rfsuite.user/settings.ini": "[dashboard]\ntheme_preflight=user/demo-tiles" },
  SUITE: (language) => ({ "scripts/rfsuite/main.lua": 'local version = {major = 0, minor = 3, revision = 0, suffix = ""}', [AUDIO + "/en/beep.wav"]: "beep", [AUDIO + "/" + language + "/beep.wav"]: "beep" }),
  async speak(card, language) {
    for (const { name } of await card.list(AUDIO)) if (name !== "en" && name !== language) { await card.remove(AUDIO + "/" + name + "/beep.wav"); await card.remove(AUDIO + "/" + name, false, "directory"); }
    await card.write(AUDIO + "/" + language + "/beep.wav", encoder.encode("beep"));
  },
  packed: ethosFiles, entry: "scripts/rfsuite/main.lua",
  others: { "another language": { [AUDIO + "/de/beep.wav"]: null }, "another version": { "scripts/rfsuite/main.lua": "major = 1, minor = 0, revision = 0" },
    "built from source": { "scripts/rfsuite/main.lua": 'major = 0, minor = 3, revision = 0, suffix = "0.3.0-master-0123456789ab"' } }
});
