import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { serveSite } from "../tools/serve-site.mjs";
import { sha256 } from "../dist/app/hash.js";
import { compareVersions } from "../dist/app/selection.js";
import { ethosFiles, luaFiles, localRelease, suiteFiles, zipFiles } from "./fixtures.mjs";

const channel = process.argv[2] ?? "chrome";
const quick = process.argv.includes("--quick");
const catalog = JSON.parse(await readFile(new URL("../dist/catalog.json", import.meta.url), "utf8"));
const de = JSON.parse(await readFile(new URL("../i18n/de.json", import.meta.url), "utf8"));
const EN = JSON.parse(await readFile(new URL("../i18n/en.json", import.meta.url), "utf8"));
// Every language of the updater, by its code.
const languages = Object.fromEntries(await Promise.all(Object.keys(JSON.parse(await readFile(new URL("../i18n/languages.json", import.meta.url), "utf8")))
  .map(async (code) => [code, JSON.parse(await readFile(new URL("../i18n/" + code + ".json", import.meta.url), "utf8"))])));
const server = await serveSite(0);
const url = "http://127.0.0.1:" + server.address().port + "/";
const browser = await chromium.launch({ channel });
let checks = 0;
const check = (condition, name) => { assert(condition, name); checks++; console.log("ok", name); };
const channelRank = { release: 0, candidate: 1, snapshot: 2 };
const byId = (id) => catalog.releases.filter((r) => r.packageId === id && (r.language === "en" || r.language === "all"))
  .sort((a, b) => channelRank[a.channel] - channelRank[b.channel] || Date.parse(b.published ?? "1970-01-01") - Date.parse(a.published ?? "1970-01-01"))[0];

async function newContext(support = true, options = {}, from = browser) {
  const context = await from.newContext({ acceptDownloads: true, locale: "en-US", ...options });
  await context.addInitScript((enabled) => {
    Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: enabled ? async () => navigator.storage.getDirectory() : undefined });
    Object.defineProperty(navigator, "hid", { configurable: true, value: {
      async requestDevice({ filters }) {
        window.hidFilter = filters;
        return [{ vendorId: 0x0483, productId: 0x5750, opened: false,
          async open() { this.opened = true; }, async close() { this.opened = false; },
          async sendReport(id, data) { window.hidReport = [id, ...data]; }
        }];
      },
      async getDevices() { return window.hidKnown ?? []; },
      addEventListener(type, listener) { (window.hidListeners ??= {})[type] = listener; }
    } });
    window.fireHid = (type) => window.hidListeners?.[type]?.({ device: { vendorId: 0x0483, productId: 0x5750 } });
    // The Screen Wake Lock API, counted: headless Chrome need not grant it.
    window.wakeLocks = { held: 0, released: 0 };
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: {
      async request(type) { if (type !== "screen") throw new TypeError(type); await new Promise((resolve) => setTimeout(resolve, window.wakeDelay ?? 0)); window.wakeLocks.held++; return { async release() { window.wakeLocks.released++; } }; }
    } });
  }, support);
  await context.route("https://api.github.com/**", async (route) => {
    if (route.request().url().includes("/repos/rotorflight/radio-updater/releases")) {
      const asset = (t) => ({ name: "rotorflight-updater-0.1.1-" + t + ".zip", size: 1, browser_download_url: "https://github.com/rotorflight/radio-updater/releases/download/release/0.1.1/rotorflight-updater-0.1.1-" + t + ".zip" });
      return route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" }, body: JSON.stringify([
        { tag_name: "release/0.1.1", name: "Rotorflight Updater 0.1.1", prerelease: false, draft: false, html_url: "https://github.com/rotorflight/radio-updater/releases/tag/release/0.1.1",
          assets: ["windows-x64", "macos-arm64", "macos-x64", "linux-x64"].map(asset) }]) });
    }
    // Master and the branches of the Lua scripts; the other packages answer 404, as a refused
    // GitHub request would, so both the branch entries and the single fallback line are seen.
    const json = (body) => route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const scripts = "https://api.github.com/repos/rotorflight/rotorflight-lua-scripts";
    const address = route.request().url();
    if (address === scripts) return json({ default_branch: "master" });
    if (address.startsWith(scripts + "/branches?")) return json([{ name: "RF-1.0.x", commit: { sha: "c".repeat(40) } }, { name: "RF-2.2.x", commit: { sha: "b".repeat(40) } }, { name: "master", commit: { sha: "a".repeat(40) } }]);
    if (address === scripts + "/commits/" + "a".repeat(40)) return json({ commit: { committer: { date: "2026-12-01T10:00:00Z" } } });
    const id = Number(route.request().url().split("/").at(-1));
    const release = catalog.releases.find((item) => item.githubAssetId === id);
    if (!release) return route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" });
    return route.fulfill({ status: 200, headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" },
      body: JSON.stringify({ name: release.asset, size: release.size, digest: "sha256:" + release.sha256 }) });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Every dialog is accepted unless a check sets page.answerDialog (and reads page.dialogs).
  page.dialogs = [];
  page.on("dialog", (dialog) => { page.dialogs.push(dialog.message()); return (page.answerDialog ?? ((d) => d.accept()))(dialog); });
  await page.goto(url);
  await page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("Loading"));
  assert.notEqual(await page.locator("#catalog-state").textContent(), "Catalogue unavailable");
  check(errors.length === 0, "page loaded without JavaScript errors");
  check(/^\d+\.\d+\.\d+(-snapshot|\+([0-9a-f]{7}|unknown))?$/.test(await page.locator("#updater-version").textContent()), "page shows the updater version");
  check(await page.evaluate(() => navigator.serviceWorker.ready.then((registration) => !!registration.active)), "the service worker is active (installable, opens offline)");
  return { context, page, errors };
}

async function seed(page, files) {
  await page.evaluate(async (source) => {
    const { BrowserCardStore } = await import("/app/browser-store.js");
    const store = new BrowserCardStore(await navigator.storage.getDirectory());
    for (const [path, content] of Object.entries(source)) await store.write(path, new TextEncoder().encode(content));
  }, files);
}
async function read(page, path) {
  return page.evaluate(async (path) => {
    const { BrowserCardStore } = await import("/app/browser-store.js");
    const store = new BrowserCardStore(await navigator.storage.getDirectory());
    const bytes = await store.read(path);
    return bytes ? new TextDecoder().decode(bytes) : null;
  }, path);
}
async function waitOperation(page) {
  await page.waitForFunction(() => !document.querySelector("#choose-card").disabled, undefined, { timeout: 240_000 });
  const message = await page.locator("#result").textContent();
  if (await page.locator("#result").evaluate((element) => element.classList.contains("error"))) {
    throw new Error("Updater UI operation failed: " + message);
  }
  return message;
}
async function choose(page, id) {
  const row = page.locator('[data-package="' + id + '"]');
  const release = byId(id);
  assert(release);
  // Ticking the box re-renders every row, so it is set before any row is chosen and never cleared here.
  if (release.channel !== "release") await page.locator("#include-test").check();
  await row.locator("select[data-field=version]").selectOption(release.tag);
  await row.locator("select[data-field=language]").selectOption(release.language);
  await row.locator("input[type=checkbox]").check();
}
// What sticks out of a page of this width or is cut off in it, by its id, class or text.
async function cutOff(page, width) {
  return page.evaluate((width) => {
    const seen = [...document.querySelectorAll("header *, main *, footer *, dialog *")].filter((item) => item.getClientRects().length && !item.closest("option, .visually-hidden, #progress-label, pre"));
    const named = (item) => item.id || item.className || item.textContent.trim().slice(0, 30);
    return [...(document.documentElement.scrollWidth > width ? ["the page: " + document.documentElement.scrollWidth] : []),
      ...seen.filter((item) => { const box = item.getBoundingClientRect(); return box.width && (box.left < -.5 || box.right > width + .5); }).map(named),
      ...seen.filter((item) => !/^(INPUT|SELECT|PROGRESS)$/.test(item.tagName) && getComputedStyle(item).display !== "inline" && item.scrollWidth > item.clientWidth + 1).map((item) => named(item) + " (cut)")];
  }, width);
}
// The page as it stands, on a tablet upright and at the narrowest width of the closer layout, in these languages.
// `parts` make up the state and have to be in the page at every measurement; `prepare` puts back what a
// change of the language takes away.
async function fitsTablet(page, state, parts, { codes = Object.keys(languages), prepare } = {}) {
  const size = page.viewportSize(), before = await page.locator("#ui-language").inputValue(), cut = [];
  for (const width of [751, 800]) for (const code of codes) {
    await page.setViewportSize({ width, height: 1280 });
    if (codes.length > 1) { await speak(page, code); await page.waitForFunction(() => !document.querySelector("#ui-language").disabled); }
    await prepare?.();
    for (const part of parts) assert(await page.locator(part).isVisible(), part + " is measured " + state);
    cut.push(...(await cutOff(page, width)).map((item) => width + " px, " + code + ": " + item));
  }
  await page.setViewportSize(size);
  if (codes.length > 1) await speak(page, before);
  check(cut.length === 0, "nothing is cut off at 751 and 800 px, " + state + (cut.length ? ": " + cut.join("; ") : ""));
}
async function speak(page, code) {
  await page.locator("#ui-language").selectOption(code);
  await page.waitForFunction((text) => document.querySelector("#refresh-catalog").textContent === text, languages[code]["header.refresh"]);
}
async function cardSelected(page, name) {
  await page.locator("#choose-card").click();
  await page.waitForFunction((name) => document.querySelector("#card-name").textContent.includes(name) &&
    !document.querySelector("#choose-card").disabled, name);
}

try {
  const fallback = await newContext(false);
  check(await fallback.page.locator("#choose-card").isDisabled(), "unsupported-browser folder access is disabled");
  await fallback.page.waitForSelector("#desktop-panel:not([hidden])");
  check((await fallback.page.locator("#desktop-builds a.primary-link").textContent()).startsWith("Download for") &&
    await fallback.page.locator("#desktop-builds a").count() === 5 &&
    await fallback.page.locator("#desktop-panel").evaluate((p) => p.classList.contains("highlight")),
    "the desktop app is offered for this computer first, highlighted where the page cannot write");
  check(await fallback.page.locator("#capabilities").evaluate((d) => d.open) &&
    await fallback.page.locator('[data-capability="cardAccess"]').getAttribute("data-available") === "false",
    "the capability box opens by itself and says the card cannot be written in this browser");
  const scriptsRow = fallback.page.locator('[data-package="lua-scripts"]');
  const versionNames = () => scriptsRow.locator("select[data-field=version] option").allTextContents();
  check(!(await fallback.page.locator("#include-test").isChecked()), "test versions are off by default");
  check((await versionNames()).every((name) => !/\((release candidate|snapshot)\)/.test(name)), "without the box only releases are offered");
  // One tab per radio system: the first visit shows EdgeTX, as the first in alphabetical order.
  const tab = (page, system) => page.locator("#tab-" + system.toLowerCase());
  const selected = async (page) => (await page.locator("#system-tabs [aria-selected=true]").allTextContents()).join();
  const rows = (page) => page.locator("[data-package]").evaluateAll((items) => items.map((item) => item.dataset.package));
  check(await selected(fallback.page) === "EdgeTX" && JSON.stringify(await rows(fallback.page)) === '["edgetx-suite","lua-scripts"]' &&
    await fallback.page.locator("#switch-ethos").isHidden(), "the EdgeTX tab shows the EdgeTX packages only and no Ethos step");
  const tabBoxes = await fallback.page.locator("#system-tabs [role=tab]").evaluateAll((items) => items.map((item) => [item.textContent, Math.round(item.getBoundingClientRect().width)]));
  check(tabBoxes.map(([name]) => name).join() === "EdgeTX,Ethos" && tabBoxes[0][1] === tabBoxes[1][1], "the two tabs are alike and in alphabetical order");
  await tab(fallback.page, "Ethos").click();
  check(await selected(fallback.page) === "Ethos" && JSON.stringify(await rows(fallback.page)) === '["ethos-suite"]' &&
    await fallback.page.locator("#local-package").count() === 0, "a click on Ethos shows the Ethos package only; a local ZIP has no package to choose");
  await fallback.page.reload();
  await fallback.page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("Loading"));
  check(await selected(fallback.page) === "Ethos", "the chosen tab is remembered");
  // Keyboard: the open tab is in the Tab order, the arrows move between the tabs, Enter opens one.
  await tab(fallback.page, "Ethos").focus();
  await fallback.page.keyboard.press("ArrowRight");
  const focused = () => fallback.page.evaluate(() => document.activeElement?.textContent);
  check(await focused() === "EdgeTX" && await selected(fallback.page) === "Ethos", "the arrow keys move the focus to the other tab without opening it");
  await fallback.page.keyboard.press("Enter");
  check(await selected(fallback.page) === "EdgeTX", "Enter opens the focused tab");
  await fallback.page.keyboard.press("End");
  const atEnd = await focused();
  await fallback.page.keyboard.press("Home");
  check(atEnd === "Ethos" && await focused() === "EdgeTX", "End and Home move to the last and the first tab");
  await fallback.page.keyboard.press("ArrowLeft");
  await fallback.page.keyboard.press(" ");
  check(await selected(fallback.page) === "Ethos", "Space opens the focused tab");
  // Below them, Download | Local ZIP: the same tab pattern, Download first, kept per system tab.
  const source = (page) => page.locator("#source-tabs [aria-selected=true]").evaluate((item) => item.dataset.source);
  const panels = (page) => page.evaluate(() => [document.querySelector("#source-download").hidden, document.querySelector("#source-local").hidden].join());
  check(JSON.stringify(await fallback.page.locator("#source-tabs [role=tab]").allTextContents()) === '["Download","Local ZIP"]' &&
    await source(fallback.page) === "download" && await panels(fallback.page) === "false,true" &&
    await fallback.page.locator("#local-panel").count() === 0, "Download | Local ZIP beside the system tabs, Download open first, the local ZIP no longer folded");
  await fallback.page.locator("#tab-local").click();
  check(await source(fallback.page) === "local" && await panels(fallback.page) === "true,false" &&
    await fallback.page.locator("#local-form").isVisible() && await fallback.page.locator("#install-selected").isHidden(),
    "Local ZIP shows the local-ZIP form only");
  await tab(fallback.page, "EdgeTX").click();
  check(await source(fallback.page) === "download", "the other system tab keeps its own choice");
  await tab(fallback.page, "Ethos").click();
  check(await source(fallback.page) === "local", "and the first one its own");
  await fallback.page.reload();
  await fallback.page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("Loading"));
  check(await selected(fallback.page) === "Ethos" && await source(fallback.page) === "local" && await panels(fallback.page) === "true,false",
    "the chosen source tab is remembered");
  await fallback.page.locator("#tab-local").focus();
  await fallback.page.keyboard.press("ArrowLeft");
  check(await focused() === "Download" && await source(fallback.page) === "local", "the arrow keys move the focus between the source tabs without opening one");
  await fallback.page.keyboard.press("Enter");
  check(await source(fallback.page) === "download" && await selected(fallback.page) === "Ethos", "Enter opens the focused source tab, the system tab stays");
  await fallback.page.keyboard.press("End");
  const sourceEnd = await focused();
  await fallback.page.keyboard.press("Home");
  check(sourceEnd === "Local ZIP" && await focused() === "Download", "End and Home move to the last and the first source tab");
  await fallback.page.keyboard.press("ArrowRight");
  await fallback.page.keyboard.press(" ");
  check(await source(fallback.page) === "local", "Space opens the focused source tab");
  await fallback.page.locator("#tab-download").click();
  // Taken from the catalogue: the check holds whether or not a package has a release yet.
  for (const id of ["edgetx-suite", "lua-scripts", "ethos-suite"]) {
    await tab(fallback.page, id === "ethos-suite" ? "Ethos" : "EdgeTX").click();
    const testOnly = catalog.releases.some((r) => r.packageId === id) && !catalog.releases.some((r) => r.packageId === id && r.channel === "release");
    check((await fallback.page.locator('[data-package="' + id + '"]').textContent()).includes("Only test versions are published yet") === testOnly,
      id + ": the hint appears exactly when only test versions are published");
  }
  await tab(fallback.page, "EdgeTX").click();
  await fallback.page.locator("#include-test").check();
  const withTest = await versionNames();
  const luaChannels = new Set(catalog.releases.filter((r) => r.packageId === "lua-scripts").map((r) => r.channel));
  check(withTest.some((name) => name.includes("(release candidate)")) === luaChannels.has("candidate") &&
    withTest.some((name) => name.includes("(snapshot)")) === luaChannels.has("snapshot"), "the box adds exactly the test versions the catalogue has");
  check(!/\(/.test(withTest[0]), "releases stay first with the box");
  await fallback.page.waitForFunction(() => document.querySelector('[data-package="lua-scripts"] option[data-development]')?.textContent.startsWith("master ("));
  const developmentEntries = (id) => fallback.page.locator('[data-package="' + id + '"] select[data-field=version] option[data-development]')
    .evaluateAll((options) => options.map((option) => [option.textContent, option.disabled]));
  check(JSON.stringify(await developmentEntries("lua-scripts")) === JSON.stringify([ ["master (aaaaaaa, 2026-12-01) | desktop app only", true], ["RF-2.2.x (bbbbbbb) | desktop app only", true] ]) &&
    (await versionNames()).slice(-2)[0].startsWith("master ("),
    "with the box, master and the branches follow the releases, disabled, as entries of the desktop app, without the one of Rotorflight 1");
  await tab(fallback.page, "Ethos").click();
  check(JSON.stringify(await developmentEntries("ethos-suite")) === JSON.stringify([ ["master / branches | desktop app only", true] ]),
    "where GitHub does not answer, a single disabled line stands for master and the branches");
  await tab(fallback.page, "EdgeTX").click();
  check((await scriptsRow.locator(".development-note a").getAttribute("href")).length > 0 &&
    (await scriptsRow.locator(".development-note").textContent()).includes("desktop app"), "the row points to the desktop app");
  await fallback.page.reload();
  await fallback.page.waitForFunction(() => document.querySelector('[data-package="lua-scripts"] option[data-development]')?.textContent.startsWith("master ("));
  check(await fallback.page.locator("#include-test").isChecked(), "Include test versions is remembered, and master and the branches are looked up again");
  await fallback.page.locator("#include-test").uncheck();
  check(await fallback.page.locator("option[data-development]").count() === 0 && await fallback.page.locator(".development-note").count() === 0,
    "without the box no development entry is listed");
  check(await fallback.page.locator("h1").textContent() === "Update your radio", "the page starts in the browser's language (English)");
  await fallback.page.locator("#ui-language").selectOption("de");
  await fallback.page.waitForFunction((title) => document.querySelector("h1").textContent === title &&
    !document.querySelector("#catalog-state").textContent.includes("..."), de["intro.title"]);
  check(await fallback.page.locator("h1").textContent() === de["intro.title"] &&
    (await scriptsRow.getByRole("button", { name: de["packages.download"] }).count()) === 1, "switching to German translates the page and the package rows");
  await fallback.page.reload();
  await fallback.page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("..."));
  check(await fallback.page.locator("h1").textContent() === de["intro.title"], "the language choice is kept");
  await fallback.page.locator("#ui-language").selectOption("en");
  await fallback.page.waitForFunction(() => document.querySelector("h1").textContent === "Update your radio" &&
    !document.querySelector("#catalog-state").textContent.includes("..."));
  check(await fallback.page.locator("#install-reason").textContent() === EN["reason.unsupported"], "a browser that cannot write to the card says so beside the button");
  // The activity log is closed until the pilot opens it or an error does.
  check(!(await fallback.page.locator("#activity-log").evaluate((box) => box.open)) && await fallback.page.locator("#activity-text").isHidden(),
    "the activity log starts closed");
  await fallback.page.locator("#activity-log summary").click();
  const log = fallback.page.waitForEvent("download");
  await fallback.page.locator("#save-log").click();
  check((await readFile(await (await log).path(), "utf8")).match(/Hosted catalogue|Gehosteter Katalog/) !== null, "activity log can be saved");

  await fallback.page.locator("#include-test").setChecked(byId("lua-scripts").channel !== "release");
  await scriptsRow.locator("select[data-field=version]").selectOption(byId("lua-scripts").tag);
  const downloaded = fallback.page.waitForEvent("download");
  await scriptsRow.getByRole("button", { name: "Download verified ZIP" }).click();
  const download = await downloaded;
  check(await sha256(await readFile(await download.path())) === byId("lua-scripts").sha256, "unsupported-browser download matches official digest");
  // Kept by the browser: the second time no package is requested, until the cache is cleared.
  const zipRequests = [];
  fallback.page.on("request", (request) => { if (request.url().includes("/packages/")) zipRequests.push(request.url()); });
  const downloadAgain = async () => {
    const saved = fallback.page.waitForEvent("download");
    await scriptsRow.getByRole("button", { name: "Download verified ZIP" }).click();
    const digest = await sha256(await readFile(await (await saved).path()));
    await fallback.page.waitForFunction(() => !document.querySelector("#clear-cache").disabled);
    return digest;
  };
  check(await downloadAgain() === byId("lua-scripts").sha256 && zipRequests.length === 0 &&
    (await fallback.page.locator("#activity-text").textContent()).includes("its SHA-256 still matches"), "a ZIP downloaded before is taken from the browser's cache, checked again");
  await fallback.page.locator("#clear-cache").click();
  await fallback.page.waitForFunction((text) => document.querySelector("#result").textContent === text, EN["status.cacheCleared"]);
  check(await downloadAgain() === byId("lua-scripts").sha256 && zipRequests.length === 1, "Clear cache removes it, and the next download asks the server again");
  await fallback.context.close();

  // One online visit is enough to open offline: a fresh profile, no reload before going offline.
  const fresh = await newContext(false);
  await fresh.page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && (!(await caches.keys()).length || !(await Promise.all((await caches.keys()).map(async (name) => (await caches.open(name)).match(new URL("catalog.json", registration.scope).pathname)))).some(Boolean))) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  });
  await fresh.context.setOffline(true);
  await fresh.page.reload();
  await fresh.page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("..."));
  check((await fresh.page.locator("#catalog-state").textContent()).startsWith("Offline catalogue") &&
    await fresh.page.locator('[data-package="lua-scripts"]').getByRole("button", { name: "Download verified ZIP" }).isDisabled(),
    "after one online visit the page opens offline with its catalogue and offers no downloads");
  await fresh.context.close();

  // A new build deployed while the page is open: its service worker takes over and the page offers
  // to reload, as the desktop app announces a newer updater. The second build is the same files
  // with a changed worker script, which is what a deploy changes for the browser.
  // Served from a copy of the build, so the deploy changes the copy and never the build itself.
  const copy = await mkdtemp(path.join(tmpdir(), "updater-deploy-"));
  try {
    const dist = fileURLToPath(new URL("../dist/", import.meta.url));
    await cp(dist, copy, { recursive: true, filter: (source) => !source.slice(dist.length).startsWith("packages") });
    // This copy's catalogue has no Ethos release at all, for the row without releases below.
    // It also carries release notes: one body with markup in it, one release that published none.
    const luaRelease = byId("lua-scripts");
    const quietRelease = catalog.releases.find((release) => release.packageId === "lua-scripts" && release.channel === "release" && release.tag !== luaRelease.tag);
    const markup = '<img src=x onerror="window.notesRan=1"><script>window.notesRan=2</script>\n## Changes\n- [a link](https://example.org/)';
    // And the suite's newest release in two languages, whatever languages the build's catalogue holds.
    const suiteRelease = catalog.releases.find((release) => release.packageId === "edgetx-suite" && release.language === "en" && release.tag === byId("edgetx-suite").tag);
    const german = (text) => text.replace(/en\.zip$/, "de.zip");
    const trimmed = { ...catalog, releases: [...catalog.releases.filter((release) => release.packageId !== "ethos-suite" && !(release.packageId === "edgetx-suite" && release.language !== "en")),
        { ...suiteRelease, language: "de", asset: german(suiteRelease.asset), file: german(suiteRelease.file) }],
      notes: [ { packageId: "lua-scripts", tag: luaRelease.tag, body: markup }, { packageId: "lua-scripts", tag: quietRelease.tag, body: "" } ] };
    await writeFile(path.join(copy, "catalog.json"), JSON.stringify(trimmed));
    const site = await serveSite(0, copy);
    try {
      const context = await browser.newContext({ locale: "en-US" });
      await context.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" }));
      const page = await context.newPage();
      const address = "http://127.0.0.1:" + site.address().port + "/";
      await page.goto(address);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.reload();
      await page.waitForFunction(() => !!navigator.serviceWorker.controller);
      await page.waitForFunction(() => !document.querySelector("#catalog-state").textContent.includes("..."));
      // The connection is lost while the list is read again: the kept copy is not taken for the answer. The server
      // drops every request until the page says that it tries again.
      const [serve] = site.listeners("request"); let dropping = true, dropped = 0;
      site.removeAllListeners("request");
      site.on("request", (request, response) => { if (dropping && request.url.endsWith("/catalog.json")) { dropped++; request.socket.destroy(); } else serve(request, response); });
      await page.locator("#refresh-catalog").click();
      await page.waitForFunction((text) => document.querySelector("#activity-text").textContent.includes(text), EN["status.listRetry"].split("(")[0]);
      dropping = false;
      await waitOperation(page);
      check(dropped > 0 && (await page.locator("#catalog-state").textContent()).startsWith(EN["catalogue.hosted"]) && !await page.locator('[data-package="lua-scripts"] button').first().isDisabled(),
        "a list lost on the way is asked for again, also where the service worker holds a copy");
      check(await page.locator("#page-update").isHidden(), "no update notice on the build the page started with (nor on the worker's first install)");
      const luaNotes = page.locator('[data-package="lua-scripts"] details.release-notes');
      check(await luaNotes.count() === 1 && !(await luaNotes.evaluate((box) => box.open)) && await luaNotes.evaluate((box) => box.name) === "release-notes",
        "each package shows its release notes, collapsed, one panel open at a time");
      await luaNotes.locator("summary").click();
      const notesText = luaNotes.locator(".notes-text");
      check(await notesText.evaluate((box) => box.children.length) === 0 && (await notesText.textContent()) === markup &&
        await page.evaluate(() => window.notesRan) === undefined,
        "release notes are plain text: markup in the body is shown as written, never parsed or run");
      const notesLinks = await luaNotes.locator(".notes-links a").evaluateAll((links) => links.map((link) => [link.href, link.rel, link.target]));
      const repository = catalog.packages.find((policy) => policy.id === "lua-scripts").repository;
      check(JSON.stringify(notesLinks) === JSON.stringify([ ["https://github.com/" + repository + "/releases/tag/" + luaRelease.tag, "noopener noreferrer", "_blank"],
        ["https://github.com/" + repository + "/blob/master/Releases.md", "noopener noreferrer", "_blank"] ]),
        "the notes link to the release page and the changelog on GitHub, nothing from the body");
      await page.locator('[data-package="lua-scripts"] select[data-field=version]').selectOption(quietRelease.tag);
      check((await page.locator('[data-package="lua-scripts"] .notes-text').textContent()) === "This release has no release notes.",
        "another version shows its own notes; a release without notes says so");
      // The language chosen by hand is remembered for its package.
      await page.locator("#include-test").setChecked(suiteRelease.channel !== "release");
      const suiteLanguage = page.locator('[data-package="edgetx-suite"] select[data-field=language]');
      check(await suiteLanguage.inputValue() === "en" && await page.evaluate(() => localStorage.getItem("updater.packageLanguages")) === null,
        "without a choice a package starts in English, and nothing is stored");
      await suiteLanguage.selectOption("de");
      await page.reload();
      await suiteLanguage.waitFor();
      check(await suiteLanguage.inputValue() === "de" && await page.evaluate(() => localStorage.getItem("updater.packageLanguages")) === '{"edgetx-suite":"de"}',
        "the language chosen by hand is remembered for its package");
      await page.locator("#tab-ethos").click();
      await page.locator("#include-test").check();
      const ethosRow = page.locator('[data-package="ethos-suite"]');
      await page.waitForFunction(() => document.querySelector('[data-package="ethos-suite"] option[data-development]'));
      check(await ethosRow.locator("select[data-field=version]").isDisabled() &&
        await ethosRow.locator("option[data-development]").count() === 1 && await ethosRow.locator(".development-note").count() === 1 &&
        await ethosRow.locator("input[type=checkbox]").isDisabled(),
        "a package without any release still lists master and the branches as desktop-only entries, and cannot be installed");
      await page.locator("#include-test").uncheck();
      await appendFile(path.join(copy, "service-worker.js"), "\n// next build\n");
      await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
      await page.waitForSelector("#page-update:not([hidden])", { timeout: 30_000 });
      check((await page.locator("#page-update").textContent()).includes("A newer version of the updater is available") &&
        await page.locator("#page-reload").isEnabled() && page.url() === address, "a newer build taking over the open page is announced with a Reload button, without reloading by itself");
      await context.close();
    } finally { await new Promise((resolve) => site.close(resolve)); }
  } finally { await rm(copy, { recursive: true, force: true }); }

  // What a row preselects and says about the version on the card, on one card with changing Lua Scripts.
  {
    const { context, page } = await newContext();
    const fill = (key, values = {}, texts = EN) => Object.entries(values).reduce((text, [name, value]) => text.replaceAll("{" + name + "}", value), texts[key]);
    const scripts = catalog.releases.filter((release) => release.packageId === "lua-scripts" && release.channel === "release")
      .sort((a, b) => compareVersions(b.version, a.version)), newest = scripts[0], older = scripts[1];
    const row = page.locator('[data-package="lua-scripts"]'), box = row.locator("input[type=checkbox]");
    const status = row.locator(".installed"), note = row.locator(".standing-note"), version = row.locator("select[data-field=version]");
    const card = async (rf2) => { await seed(page, { "RADIO/radio.yml": "board: tx15\nsemver: 2.12.6\n", "SCRIPTS/RF2/rf2.lua": rf2 }); await cardSelected(page, "EdgeTX"); };
    const shown = async () => ({ status: await status.textContent(), note: await note.count() ? await note.textContent() : "", chosen: await version.inputValue(), ticked: await box.isChecked() });
    const named = (text) => 'luaVersion = "' + text + '"';
    await card(named(older.version));
    const values = { installed: older.version, version: newest.version };
    check(JSON.stringify(await shown()) === JSON.stringify({ status: fill("packages.updateAvailable", values) + fill("packages.updateSpoken", values), note: "", chosen: newest.tag, ticked: true }),
      "an older version on the card: the newest one is preselected and ticked, and the row names both");
    const heard = await status.ariaSnapshot();
    check(heard.includes(fill("packages.updateSpoken", values)) && !heard.includes("→"), "a screen reader hears the versions in words, without the arrow");
    await page.locator("#ui-language").selectOption("de");
    await page.setViewportSize({ width: 360, height: 740 });
    const place = await status.evaluate((element) => { const own = element.getBoundingClientRect(), row = element.closest(".package"), around = row.getBoundingClientRect(); return { inside: own.left >= around.left && own.right <= around.right && around.right <= innerWidth, fits: row.scrollWidth <= row.clientWidth && element.scrollWidth <= element.clientWidth }; });
    check((await status.textContent()).startsWith(fill("packages.updateAvailable", values, de)) && place.inside && place.fits, "the whole line is readable at 360 px in German, within its row");
    // The page header fits a phone, also a narrow one: nothing sticks out to the side.
    for (const width of [320, 360, 390]) for (const [code, texts] of Object.entries({ de, en: EN })) {
      await page.setViewportSize({ width, height: 740 }); await page.locator("#ui-language").selectOption(code);
      await page.waitForFunction((text) => document.querySelector("#refresh-catalog").textContent === text, texts["header.refresh"]);
      const beyond = await page.evaluate(() => [...document.querySelectorAll(".topbar-inner > *")].filter((part) => { const own = part.getBoundingClientRect(); return own.width && (own.left < 0 || own.right > innerWidth); }).map((part) => part.id || part.className));
      check(beyond.length === 0, "the page header fits " + width + " px (" + code + ")");
    }
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator("#ui-language").selectOption("en");
    // Only a choice made by hand outlives a redraw: here the older version, over the box and back.
    await version.selectOption(older.tag);
    await page.locator("#include-test").check(); await page.locator("#include-test").uncheck();
    check(await version.inputValue() === older.tag && (await status.textContent()).startsWith("Update available"), "a version chosen by hand stays, and the row still names the update");
    await card(named(newest.version));
    check(JSON.stringify(await shown()) === JSON.stringify({ status: fill("packages.upToDate", { version: newest.version }), note: "", chosen: newest.tag, ticked: true }),
      "a new card goes back to the rule; the newest version on it is up to date");
    await card(named("999.0.0"));
    check(JSON.stringify(await shown()) === JSON.stringify({ status: fill("packages.installed", { version: "999.0.0" }), note: EN["packages.noteNewer"], chosen: newest.tag, ticked: false }),
      "a version newer than all of them is not ticked for a step back, and the row says why");
    await card(named(newest.version + "-master-0123456789ab"));
    check(JSON.stringify(await shown()) === JSON.stringify({ status: fill("packages.installed", { version: newest.version + "-master-0123456789ab" }), note: EN["packages.noteIncomparable"], chosen: newest.tag, ticked: false }),
      "a development build claims no update and is not ticked");
    // The tick goes with the version it was given for: a test version picked by hand and then hidden does
    // not hand it to an older release.
    const candidate = catalog.releases.find((release) => release.packageId === "lua-scripts" && release.channel !== "release");
    if (candidate) {
      await page.locator("#include-test").check();
      await card(named("999.0.0"));
      await version.selectOption(candidate.tag);
      check(await box.isChecked(), "a test version picked by hand is ticked");
      await page.locator("#include-test").uncheck();
      check(await version.inputValue() === newest.tag && !await box.isChecked(), "hidden again, no older version takes over its tick");
    }
    // A radio whose display the suite is not made for: nothing is said about it while the suite is neither on
    // the card nor ticked, only the quiet hint about EdgeTX.
    {
      const test = page.locator("#include-test"), suite = page.locator('[data-package="edgetx-suite"] input[type=checkbox]'), advice = page.locator("#card-advice");
      const said = async () => ({ text: await advice.textContent(), hidden: await advice.isHidden(), warning: await advice.evaluate((box) => box.classList.contains("warning")) });
      const radio = async (board, semver) => { await seed(page, { "RADIO/radio.yml": "board: " + board + "\nsemver: " + semver + "\n" }); await cardSelected(page, "EdgeTX"); };
      const small = { text: fill("card.smallDisplay", { radio: "gx10", size: "320x240" }), hidden: false, warning: true }, nothing = { text: "", hidden: true, warning: false };
      await test.check(); await radio("gx10", "2.12.6");
      check(JSON.stringify(await said()) === JSON.stringify(nothing), "a radio with a small display and without the suite: no notice");
      await suite.check();
      check(JSON.stringify(await said()) === JSON.stringify(small), "the notice comes with the tick of the suite");
      await suite.uncheck();
      check(JSON.stringify(await said()) === JSON.stringify(nothing), "and goes with it");
      await radio("pocket", "2.10.5");
      check(JSON.stringify(await said()) === JSON.stringify({ text: fill("card.edgetxOlder", { found: "2.10.5", recommended: "2.12.6" }), hidden: false, warning: false }),
        "an old EdgeTX on such a radio: the quiet hint, not what the suite would need");
      await test.uncheck();
    }
    // A tick taken away stays away while the row has nothing to offer: here the catalogue holds test versions of the suite only.
    {
      const rows = catalog.releases.filter((release) => release.packageId !== "edgetx-suite" || release.channel !== "release");
      if (!rows.some((release) => release.packageId === "edgetx-suite")) {
        const first = catalog.releases.find((release) => release.packageId === "edgetx-suite" && release.language === "en"), number = first.version + "-RC1";
        rows.push({ ...first, tag: "release/" + number, version: number, channel: "candidate", asset: first.asset.replace(first.version, number), file: first.file.replace(first.version, number) });
      }
      await page.route("**/catalog.json", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ...catalog, releases: rows }) }));
      await page.locator("#refresh-catalog").click(); await waitOperation(page);
      const test = page.locator("#include-test"), tick = page.locator('[data-package="edgetx-suite"] input[type=checkbox]');
      await seed(page, { "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 0\nM.PATCH = 1\n", "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "en"' });
      await card(named(newest.version)); await test.check();
      check(await tick.isChecked(), "a suite with test versions only is ticked for its update");
      await tick.uncheck(); await test.uncheck();
      check(await tick.isDisabled() && !await tick.isChecked(), "without test versions its row offers nothing");
      await page.locator("#ui-language").selectOption("de"); await page.locator("#ui-language").selectOption("en");
      await test.check();
      check(!await tick.isChecked(), "offered again, the tick the pilot took away stays away");
      await test.uncheck(); await card(named(newest.version)); await test.check();
      check(await tick.isChecked(), "another card starts over");
      // The page reads the card again after an action that failed, here a local ZIP that is no package.
      const readAgain = async (system) => {
        await page.locator("#tab-local").click();
        await page.locator("#local-file").setInputFiles({ name: "local.zip", mimeType: "application/zip", buffer: Buffer.from(zipFiles({ "README.md": "x" })) });
        await page.locator("#install-local").click();
        await page.waitForFunction((system) => !document.querySelector("#choose-card").disabled && document.querySelector("#card-name").textContent.endsWith("| " + system), system);
        await page.locator("#tab-download").click();
      };
      const remove = (path) => page.evaluate(async (path) => {
        const names = path.split("/"), name = names.pop();
        let folder = await navigator.storage.getDirectory();
        for (const part of names) folder = await folder.getDirectoryHandle(part);
        await folder.removeEntry(name);
      }, path);
      await tick.uncheck(); await test.uncheck();
      await readAgain("EdgeTX"); await test.check();
      check(!await tick.isChecked(), "the same card read again, the tick taken away stays away");
      await test.uncheck();
      await remove("RADIO/radio.yml"); await seed(page, { "radio.bin": "x" });
      await readAgain("Ethos");
      await remove("radio.bin"); await seed(page, { "RADIO/radio.yml": "board: tx15\nsemver: 2.12.6\n" });
      await page.locator("#tab-ethos").click(); await readAgain("EdgeTX"); await page.locator("#tab-edgetx").click(); await test.check();
      check(await tick.isChecked(), "read as a card of the other system in between, the row starts over");
      await test.uncheck(); await page.unroute("**/catalog.json");
      await page.locator("#refresh-catalog").click(); await waitOperation(page);
    }
    // A suite whose language file is there but cannot be read: no claim, no tick.
    await page.evaluate(async () => {
      const { BrowserCardStore } = await import("/app/browser-store.js");
      const plain = BrowserCardStore.prototype.read;
      BrowserCardStore.prototype.read = async function (path) { if (path.endsWith("/lib/system_locale.lua")) throw new DOMException("not readable", "NotReadableError"); return plain.call(this, path); };
    });
    await seed(page, { "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 0\nM.PATCH = 1\n", "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "de"' });
    await page.locator("#include-test").check();
    await card(named(newest.version));
    const suite = page.locator('[data-package="edgetx-suite"]');
    check(await suite.locator(".installed").textContent() === fill("packages.installed", { version: "0.0.1" }) && await suite.locator(".standing-note").textContent() === EN["packages.noteUncertain"] &&
      !await suite.locator("input[type=checkbox]").isChecked(), "an installed suite whose language cannot be read claims no update and is not ticked");
    await page.locator("#include-test").uncheck();
    await card("rf2 = {}");
    check(JSON.stringify(await shown()) === JSON.stringify({ status: EN["packages.notReadable"], note: "", chosen: newest.tag, ticked: true }), "a version that cannot be read is said so, and stays ticked");
    await context.close();
  }

  // Tablets: the install button is in view with every package of a system listed, both rows
  // of tabs share one line, and fingers find every button and list at least 40 px high.
  {
    const { context, page, errors } = await newContext(true, { viewport: { width: 1280, height: 800 }, hasTouch: true, isMobile: true });
    check(await page.evaluate(() => matchMedia("(pointer:coarse)").matches), "this page is used with fingers");
    await page.locator("#include-test").check();
    const measure = (of = page) => of.evaluate(() => {
      const box = (query) => { const { top, bottom } = document.querySelector(query).getBoundingClientRect(); return { top, bottom }; };
      return { lists: document.querySelectorAll(".package select").length, install: box("#install-selected"), systems: box("#system-tabs"), sources: box("#source-tabs"), title: box("h1"), sentence: box(".intro p"),
        low: [...document.querySelectorAll("button, select, input:not([type=checkbox])")].filter((item) => item.getClientRects().length && item.getBoundingClientRect().height < 40).map((item) => item.id || item.textContent.slice(0, 30)) };
    });
    // The tab of the other system lists nothing once a card is chosen, so Ethos comes first, without one.
    for (const [system, lists] of [ ["Ethos", 2], ["EdgeTX", 4] ]) {
      await tab(page, system).click();
      if (system === "EdgeTX") {
        await seed(page, { "RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n", "SCRIPTS/RF2/rf2.lua": 'luaVersion = "2.2.0"' });
        await cardSelected(page, "EdgeTX");
      }
      for (const [width, height] of [ [1280, 800], [800, 1280] ]) for (const code of Object.keys(languages)) {
        await page.setViewportSize({ width, height }); await speak(page, code); await page.evaluate(() => window.scrollTo(0, 0));
        const at = await measure(), where = ", " + system + " at " + width + "x" + height + " (" + code + ")";
        check(at.lists === lists && at.install.bottom > at.install.top && at.install.bottom <= height, "the install button is in view with the lists of every package" + where);
        check(at.systems.top === at.sources.top, "both rows of tabs share one line" + where);
        // Upright the sentence may go below the title: how wide it is depends on the computer's fonts.
        const beside = at.title.bottom > at.sentence.top && at.sentence.bottom > at.title.top;
        check(beside || width === 800 && at.sentence.top >= at.title.bottom, "the title and its sentence share one line, or stand below each other where it is too narrow" + where);
        check(at.low.length === 0, "every button and list is at least 40 px high" + where + (at.low.length ? ": " + at.low.join(", ") : ""));
      }
    }
    await fitsTablet(page, "with a card", ["#card-details", "#install-selected"]);
    // On a phone the rows of tabs stay one below the other, and the title above its sentence.
    await page.setViewportSize({ width: 750, height: 1000 });
    const phone = await measure();
    check(phone.sources.top >= phone.systems.bottom && phone.sentence.top >= phone.title.bottom, "at 750 px the rows of tabs stay one below the other");
    // Longer words than those of today's languages: the lines wrap, nothing is cut off.
    await page.evaluate(() => { for (const item of document.querySelectorAll(".topbar button, .top-subtitle, .intro *, .tab-row button, .packages-panel button, .packages-panel h2")) item.textContent = Array(item.role === "tab" ? 4 : 2).fill(item.textContent).join(" "); });
    await fitsTablet(page, "with labels two to four times as long", ["#tab-local", "#install-selected"], { codes: ["en"] });
    await page.setViewportSize({ width: 751, height: 1280 });
    const long = await measure();
    check(long.sources.top >= long.systems.bottom, "where the two rows of tabs do not fit beside each other, the second one goes below");
    check(errors.length === 0, "the tablet page has no uncaught errors");
    await context.close();
    // A laptop with a mouse and a touch screen: the mouse is its main pointer (4: fine), a finger the other one (2: coarse).
    const laptop = await chromium.launch({ channel, args: ["--blink-settings=primaryPointerType=4,availablePointerTypes=6"] });
    try {
      const both = await newContext(true, { viewport: { width: 1366, height: 768 } }, laptop);
      check(await both.page.evaluate(() => matchMedia("(pointer:fine)").matches && matchMedia("(any-pointer:coarse)").matches), "this page is used with a mouse and with fingers");
      await seed(both.page, { "RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n", "SCRIPTS/RF2/rf2.lua": 'luaVersion = "2.2.0"' });
      await both.page.locator("#include-test").check(); await cardSelected(both.page, "EdgeTX"); await both.page.evaluate(() => window.scrollTo(0, 0));
      const at = await measure(both.page);
      check(at.low.length === 0 && at.lists === 4 && at.install.bottom <= 768, "a touch screen beside a mouse gets buttons and lists of 40 px too, with the install button in view" + (at.low.length ? ": " + at.low.join(", ") : ""));
    } finally { await laptop.close(); }
  }

  const edge = await newContext();
  await edge.page.locator("#activity-log summary").click();
  await seed(edge.page, {
    "RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n",
    "MODELS/model.yml": "pilot's model",
    "SCRIPTS/RFSUITE/user/preferences.ini": "pilot suite data",
    "SCRIPTS/TOOLS/rfsuite.lua": "old suite",
    "SCRIPTS/TOOLS/rfsuite-core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1",
    "SCRIPTS/TOOLS/rfsuite.luac": "old bytecode",
    "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.0.0"',
    "SCRIPTS/RF2/settings.lua": "pilot RF2 settings",
    "SCRIPTS/TOOLS/rf2.lua": "old RF2 tool"
  });
  await edge.page.locator("#debug-log").check();
  // A card of the other system than the open tab switches the tab, and the log says so.
  await tab(edge.page, "Ethos").click();
  await cardSelected(edge.page, "EdgeTX");
  check(await selected(edge.page) === "EdgeTX" && (await edge.page.locator("#activity-text").textContent()).includes("switched to the EdgeTX tab"),
    "an EdgeTX card selects the EdgeTX tab by itself");
  const logLines = async (text) => (await edge.page.locator("#activity-text").textContent()).split(text).length - 1;
  await tab(edge.page, "Ethos").click();
  check(await logLines("Switched to the Ethos tab; the selected card is an EdgeTX card") === 1, "a switch by the pilot away from the card's tab is logged once");
  await edge.page.locator("#include-test").check(); await edge.page.locator("#include-test").uncheck();
  check(await logLines("Switched to the Ethos tab; the selected card is an EdgeTX card") === 1, "a re-render logs nothing more");
  await tab(edge.page, "EdgeTX").click();
  const activity = await edge.page.locator("#activity-text").textContent();
  check(/Updater \S+ \| Mozilla/.test(activity) && /Supported: secure=yes, cardAccess=yes/.test(activity), "activity log starts with version, browser and support");
  check(activity.includes("Folder chosen: ") && /Card read: EdgeTX in \d+ ms/.test(activity), "card selection steps are logged");
  check(/read RADIO\/radio\.yml \| \d+ ms/.test(activity) && /list card root \| \d+ ms/.test(activity), "debug log times each card access");
  check(!/open (file|directory) (radio\.bin|radio\.cpuid|sdcard\.cpuid|flash\.cpuid|INFO_UF2\.TXT) /.test(activity) &&
    !/open file (IMAGES|LOGS|MODELS|RADIO|SCREENSHOTS|SOUNDS|TEMPLATES|THEMES|WIDGETS|SCRIPTS) /.test(activity) &&
    activity.split("open directory SCRIPTS |").length - 1 === 1,
    "the card root is read from one listing (no marker, no folder opened as a file) and SCRIPTS is opened once");
  check((await edge.page.locator("label:has(#debug-log)").textContent()).trim() === "Debug log: record every step in detail (for a problem report)",
    "the debug log switch says what it records");
  await edge.page.locator("#debug-log").uncheck();
  check(await edge.page.evaluate(() => localStorage.getItem("updater.debugLog")) === "0", "debug log switch is remembered");
  check(await edge.page.locator("#card-details").textContent().then((text) => text.includes("tx16smk3")), "EdgeTX card and installed software detected");
  check(await edge.page.locator('[data-package="ethos-suite"]').count() === 0, "incompatible software omitted");
  if (quick) await edge.page.locator('[data-package="edgetx-suite"] input[type=checkbox]').uncheck();
  else await choose(edge.page, "edgetx-suite");
  await choose(edge.page, "lua-scripts");
  // A choice survives a round trip through the other tab (an installed package is ticked by
  // default, so a lost choice would come back ticked), and nothing of a hidden tab is installed.
  const scriptsBox = edge.page.locator('[data-package="lua-scripts"] input[type=checkbox]');
  await scriptsBox.uncheck();
  await tab(edge.page, "Ethos").click();
  await tab(edge.page, "EdgeTX").click();
  check(!(await scriptsBox.isChecked()), "an unticked package stays unticked after a round trip through the other tab");
  await scriptsBox.check();
  await tab(edge.page, "Ethos").click();
  check(await edge.page.locator("#install-selected").isDisabled(), "on the other tab the ticked EdgeTX packages are not installable");
  await tab(edge.page, "EdgeTX").click();
  check(await edge.page.locator('[data-package="lua-scripts"] input[type=checkbox]').isChecked() &&
    await edge.page.locator("#install-selected").isEnabled(), "back on the EdgeTX tab the tick is still there");
  // While nothing can be installed the reason stands beside the button; a version chosen by hand ticks
  // its package, a redraw does not.
  const reason = () => edge.page.locator("#install-reason").evaluate((line) => line.hidden ? "" : line.textContent);
  const suiteBox = edge.page.locator('[data-package="edgetx-suite"] input[type=checkbox]'), suiteTicked = await suiteBox.isChecked();
  check(await reason() === "", "no reason is shown while the packages can be installed");
  if (suiteTicked) await suiteBox.uncheck();
  await scriptsBox.uncheck();
  check(await reason() === EN["reason.nothingTicked"] && await edge.page.locator("#install-selected").isDisabled(), "without a tick the page says to tick a package");
  await tab(edge.page, "Ethos").click();
  check(await reason() === EN["reason.otherCard"].replaceAll("{system}", "EdgeTX"), "on the other tab the page says which tab the card belongs to");
  await tab(edge.page, "EdgeTX").click();
  check(!await scriptsBox.isChecked(), "a redraw ticks nothing");
  const scriptsVersion = edge.page.locator('[data-package="lua-scripts"] select[data-field=version]'), kept = await scriptsVersion.inputValue();
  const others = await scriptsVersion.locator("option:not([disabled])").evaluateAll((options) => options.map((option) => option.value));
  await scriptsVersion.selectOption(others.find((value) => value !== kept));
  check(await scriptsBox.isChecked() && await reason() === "" && await edge.page.locator("#install-selected").isEnabled(), "a version chosen by hand ticks its package");
  await scriptsBox.uncheck();
  await tab(edge.page, "Ethos").click(); await tab(edge.page, "EdgeTX").click();
  check(!await scriptsBox.isChecked(), "a tick taken away stays away until the next choice by hand");
  await scriptsVersion.selectOption(kept);
  check(await scriptsBox.isChecked(), "the next choice by hand ticks it again");
  if (suiteTicked) await suiteBox.check();
  // The status of an action sits right below the tab rows and stays at the top of the window while
  // it runs, with Cancel beside it and the notice to keep the page open.
  await edge.page.evaluate(() => window.scrollTo(0, 0));
  check(await edge.page.locator("#action-bar").isHidden(), "the status bar is not shown while nothing runs");
  // Every text the status line shows during the installation, to see it never reads Ready while busy.
  await edge.page.evaluate(() => {
    window.statusTexts = []; window.stepTexts = [];
    new MutationObserver(() => window.stepTexts.push(document.querySelector("#run-steps [aria-current]")?.dataset.step ?? "")).observe(document.querySelector("#run-steps"), { childList: true });
    new MutationObserver(() => { if (document.querySelector("#action-bar").classList.contains("busy")) window.statusTexts.push(document.querySelector("#progress-label").textContent); })
      .observe(document.querySelector("#progress-label"), { childList: true, characterData: true, subtree: true });
  });
  await edge.page.locator("#install-selected").click();
  const sticky = await (await edge.page.waitForFunction(() => {
    const bar = document.querySelector("#action-bar");
    if (!bar.classList.contains("busy") || bar.hidden) return false;
    window.scrollTo(0, 0);
    const tabs = document.querySelector("#source-tabs").getBoundingClientRect(), panel = document.querySelector("#system-main").getBoundingClientRect();
    const place = bar.getBoundingClientRect();
    const under = place.top >= tabs.bottom && place.top - tabs.bottom < 40 && place.bottom <= panel.top;
    window.scrollTo(0, document.documentElement.scrollHeight);
    return { under, label: document.querySelector("#progress-label").textContent, top: bar.getBoundingClientRect().top, cancel: !document.querySelector("#cancel-action").hidden, keep: !document.querySelector("#keep-open").hidden,
      keepText: document.querySelector("#keep-open").textContent };
  }, undefined, { polling: "raf", timeout: 60_000 })).jsonValue();
  check(!["", "Ready.", "Installation complete."].includes(sticky.label), "the first status of an action is its own, not what was left there");
  check(sticky.under, "while an action runs its status and progress are right below the tab rows, above the panels");
  check(Math.abs(sticky.top) < 2, "while the action runs the status stays at the top of the window when the page is scrolled");
  check(sticky.cancel && sticky.keep && sticky.keepText === EN["action.keepOpen"], "Cancel and the keep-open notice are shown while it runs");
  check(await tab(edge.page, "Ethos").isDisabled() && await tab(edge.page, "EdgeTX").isDisabled() &&
    await edge.page.locator("#tab-download").isDisabled() && await edge.page.locator("#tab-local").isDisabled(), "the tabs and the source tabs are disabled while an action runs");
  const installed = await waitOperation(edge.page);
  const texts = await edge.page.evaluate(() => window.statusTexts);
  check(texts.includes("Checking the card…") && !texts.includes("Ready."), "the status says the card is being checked and never reads Ready while the action runs");
  check(await edge.page.locator("#action-bar").isVisible() && !await edge.page.locator("#action-bar").evaluate((bar) => bar.classList.contains("busy")) &&
    await edge.page.locator("#cancel-action").isHidden() && await edge.page.locator("#keep-open").isHidden(),
    "Cancel and the notice go once the action is over; the steps and the result stay in the status bar");
  // The steps with what an action shows beside them while it runs.
  check(await edge.page.locator("#run-steps .step").count() > 1, "the steps are shown");
  await fitsTablet(edge.page, "with the steps of an installation", ["#run-steps", "#cancel-action", "#keep-open"], { prepare: () =>
    edge.page.evaluate(() => { for (const id of ["cancel-action", "keep-open"]) document.getElementById(id).hidden = false; }) });
  await edge.page.evaluate(() => { for (const id of ["cancel-action", "keep-open"]) document.getElementById(id).hidden = true; });
  const ended = await edge.page.evaluate(() => ({ steps: [...document.querySelectorAll("#run-steps .step")].map((row) => row.className + " " + row.dataset.step),
    title: document.querySelector("#run-title").textContent, time: document.querySelector("#run-time").textContent, outcome: document.querySelector("#run-outcome").textContent }));
  check(ended.steps.length >= 6 && ended.steps.every((row) => row.startsWith("step done ")) && ended.steps[0].endsWith(" download"), "every step is ticked at the end");
  check(/ files new, .* replaced, .* unchanged, .* removed\./.test(ended.outcome) && /^Took \d+:\d\d$/.test(ended.time) && /package \d of \d|\d/.test(ended.title),
    "at the end the summary names the files and the time: " + ended.outcome);
  await edge.page.locator("#ui-language").selectOption("de");
  await edge.page.waitForFunction(() => / ersetzt, /.test(document.querySelector("#run-outcome").textContent) && !document.querySelector("#ui-language").disabled);
  check(await edge.page.locator("#action-bar").isVisible() && await edge.page.locator("#result").isVisible(), "the outcome is still there in another language");
  await edge.page.locator("#ui-language").selectOption("en");
  await edge.page.waitForFunction(() => / files new/.test(document.querySelector("#run-outcome").textContent) && !document.querySelector("#ui-language").disabled);
  const seen = await edge.page.evaluate(() => window.stepTexts);
  check(seen.some((text) => text.includes("prepare") || text.includes("place")) && seen.length > 3, "the steps moved on while the installation ran");
  const locks = await edge.page.evaluate(() => window.wakeLocks);
  check(locks.held >= 1 && locks.released === locks.held, "the screen is kept on while the action runs (Screen Wake Lock) and let go after");
  const installLog = await edge.page.locator("#activity-text").textContent();
  check(installLog.includes("Removing temporary files") && /Verifying installation took \d+\.\d s/.test(installLog) &&
    /files are on the card in the same size/.test(installLog), "the log names each phase with the time it took, the unchanged files and the cleanup");
  check(installed.includes("Installed " + (quick ? "1" : "2") + " package"), "selected actual EdgeTX packages installed through the UI");
  check((await read(edge.page, "SCRIPTS/RF2/rf2.lua")).includes(byId("lua-scripts").version), "Lua scripts release read back");
  check(await read(edge.page, "SCRIPTS/RF2/settings.lua") === "pilot RF2 settings", "pilot settings preserved");
  check(await read(edge.page, "MODELS/model.yml") === "pilot's model", "model preserved");
  if (!quick) {
    check(await read(edge.page, "SCRIPTS/RFSUITE/user/preferences.ini") === "pilot suite data", "suite user data preserved");
    check(await read(edge.page, "SCRIPTS/TOOLS/rfsuite.luac") === null, "stale suite entry bytecode removed");
  }

  // Cancel through the page: each card read and write is slowed down, so the press lands while the
  // installation runs. Before staging nothing is written; during staging the installation stops
  // after the current file and Resume finishes it.
  // Its test.lua differs from the next fixture's, so that one has it to move again.
  const cancelZip = zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.0.7"', "SCRIPTS/RF2/MSP/test.lua": "code of the cancelled run",
    "SCRIPTS/RF2/MSP/more.lua": "more code ".repeat(50) });
  const cancelAt = async (phaseName, before = async () => {}) => {
    await edge.page.evaluate(() => {
      const proto = FileSystemFileHandle.prototype, folders = FileSystemDirectoryHandle.prototype;
      window.slowCard = { getFile: proto.getFile, createWritable: proto.createWritable, values: folders.values };
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const slow = (original) => async function (...args) { await wait(250); return original.apply(this, args); };
      proto.getFile = slow(proto.getFile); proto.createWritable = slow(proto.createWritable);
      folders.values = async function* () { await wait(250); yield* window.slowCard.values.call(this); };
    });
    edge.page.dialogs = [];
    await edge.page.locator("#tab-local").click();
    await edge.page.locator("#local-sha").fill("");
    await edge.page.locator("#local-file").setInputFiles({ name: "cancel.zip", mimeType: "application/zip",
      buffer: Buffer.from(cancelZip) });
    await edge.page.locator("#install-local").click();
    await edge.page.waitForFunction((name) => document.querySelector("#progress-label").textContent.startsWith(name), phaseName, { polling: "raf", timeout: 60_000 });
    await before();
    await edge.page.locator("#cancel-action").click();
    await edge.page.waitForFunction(() => !document.querySelector("#choose-card").disabled, undefined, { timeout: 120_000 });
    await edge.page.evaluate(() => { const proto = FileSystemFileHandle.prototype; proto.getFile = window.slowCard.getFile; proto.createWritable = window.slowCard.createWritable;
      FileSystemDirectoryHandle.prototype.values = window.slowCard.values; });
    const outcome = { message: await edge.page.locator("#result").textContent(), log: await edge.page.locator("#activity-text").textContent() };
    await edge.page.locator("#local-file").setInputFiles([]); // what was found in it goes with it
    await edge.page.locator("#tab-download").click();
    return outcome;
  };
  let cancelled = await cancelAt("Comparing with the card");
  check(cancelled.message === "Cancelled. Nothing was written to the card." && cancelled.log.includes("Cancelled by the user: Comparing with the card") &&
    await edge.page.locator("#recovery").isHidden() && await read(edge.page, "RFUPDATE/transaction.json") === null, "Cancel before staging stops with nothing written, and the log says where");
  let lockedAgain = false, asked = "";
  check(!(await edge.page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })))), "the page closes without a question once nothing runs");
  cancelled = await cancelAt("Staging package", async () => {
    // A reload while the card is written: the browser asks, and a "stay" leaves the installation running.
    edge.page.answerDialog = (dialog) => { asked = dialog.type(); return dialog.dismiss(); };
    await edge.page.reload({ timeout: 2_000 }).catch(() => {});
    edge.page.answerDialog = undefined;
    // The page goes to the background and comes back, as on a tablet whose app is left for a moment.
    lockedAgain = await edge.page.evaluate(() => {
      const before = window.wakeLocks.held;
      const show = (state) => { Object.defineProperty(document, "visibilityState", { configurable: true, value: state }); document.dispatchEvent(new Event("visibilitychange")); };
      show("hidden"); show("visible");
      delete document.visibilityState;
      return new Promise((resolve) => setTimeout(() => resolve(window.wakeLocks.held === before + 1), 50));
    });
  });
  check(asked === "beforeunload", "the browser asks before the page is reloaded while an installation runs");
  check(lockedAgain && cancelled.log.includes("The page was hidden while the action ran.") && cancelled.log.includes("The page is in view again."),
    "a page hidden while an action runs is logged, and the screen lock is taken again on return");
  check(cancelled.message.startsWith("Cancelled after the current file.") && cancelled.log.includes("Cancelled by the user: Staging package") &&
    await edge.page.locator("#recovery").isVisible(), "Cancel during staging stops after the current file and offers to resume");
  await edge.page.locator("#repair-file").setInputFiles({ name: "cancel.zip", mimeType: "application/zip",
    buffer: Buffer.from(cancelZip) });
  check((await waitOperation(edge.page)).includes("Recovery") && (await read(edge.page, "SCRIPTS/RF2/rf2.lua")).includes("1.0.7"), "the cancelled installation is finished by Resume with the ZIP");

  // Prepared files of a release that is in no catalogue any more: Resume finds the kept ZIP by itself.
  const keptZip = zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.0.8"', "SCRIPTS/RF2/MSP/test.lua": "kept code" }), keptRelease = localRelease("lua-scripts", keptZip, "1.0.8");
  await edge.page.evaluate(async ({ release, data }) => {
    const { BrowserCardStore } = await import("/app/browser-store.js");
    const { installPackage } = await import("/app/transaction.js");
    const controller = new AbortController();
    await installPackage(new BrowserCardStore(await navigator.storage.getDirectory()), release, new Uint8Array(data),
      (event) => { if (event.phase === "Staging package") controller.abort(); }, { signal: controller.signal }).catch(() => {});
  }, { release: keptRelease, data: Array.from(keptZip) });
  await cardSelected(edge.page, "EdgeTX");
  check(await edge.page.locator("#resume").isEnabled(), "Resume can be pressed while files are prepared, whatever the catalogue holds");
  await edge.page.locator("#resume").click();
  await assert.rejects(waitOperation(edge.page), /Original ZIP unavailable in the catalogue\. Choose the original file\./);
  await edge.page.evaluate(async ({ release, data }) => {
    const { ZipCache } = await import("/app/zip-cache.js");
    await new ZipCache().put(release, new Uint8Array(data));
  }, { release: keptRelease, data: Array.from(keptZip) });
  await edge.page.locator("#resume").click();
  check((await waitOperation(edge.page)).includes("Recovery") && (await read(edge.page, "SCRIPTS/RF2/rf2.lua")).includes("1.0.8"),
    "Resume finishes the prepared installation from the kept ZIP");

  // The browser grants the screen lock only after the action is over (the question was declined).
  const lockCount = await edge.page.evaluate(() => { window.wakeDelay = 300; return { ...window.wakeLocks }; });
  await edge.page.locator('[data-package="lua-scripts"] input[type=checkbox]').check();
  edge.page.answerDialog = (dialog) => dialog.dismiss();
  await edge.page.locator("#install-selected").click();
  await edge.page.waitForFunction((count) => window.wakeLocks.held > count.held, lockCount);
  edge.page.answerDialog = undefined;
  await edge.page.waitForFunction((count) => window.wakeLocks.released - count.released === window.wakeLocks.held - count.held, lockCount, { timeout: 5_000 });
  check(true, "a screen lock granted after the action is over is let go at once");
  await edge.page.evaluate(() => { window.wakeDelay = 0; });

  const fixture = zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.1.0"' });
  const fixtureRelease = localRelease("lua-scripts", fixture, "1.1.0");
  const moved = await edge.page.evaluate(async ({ release, data }) => {
    const { BrowserCardStore } = await import("/app/browser-store.js");
    const { installPackage } = await import("/app/transaction.js");
    const store = new BrowserCardStore(await navigator.storage.getDirectory());
    // Files are moved into place where the browser can (OPFS can); the card goes away at one of
    // them, so that move and the copy it would fall back to both fail.
    const original = { write: store.write.bind(store), move: store.move.bind(store) };
    let moves = 0;
    const removed = (path) => { if (path === "SCRIPTS/RF2/MSP/test.lua") throw new Error("Simulated card removal"); };
    store.write = async (path, bytes) => { removed(path); await original.write(path, bytes); };
    store.move = async (from, to) => { removed(to); await original.move(from, to); moves++; };
    try { await installPackage(store, release, new Uint8Array(data)); }
    catch (error) { if (!String(error).includes("Simulated card removal")) throw error; }
    return moves;
  }, { release: fixtureRelease, data: Array.from(fixture) });
  check(moved > 0, "staged files are moved into place in the browser (FileSystemHandle.move)");
  await cardSelected(edge.page, "EdgeTX");
  check(await edge.page.locator("#recovery").isVisible() && await edge.page.locator("#cancel").isHidden(), "applying transaction displayed as recovery-only");
  await fitsTablet(edge.page, "with an interrupted installation", ["#recovery", "#resume"]);
  // rf2.lua names another version in the same size, so the interrupted run had left it to its final
  // check: only the ZIP has the new one, and this ZIP is in no catalogue.
  await edge.page.locator("#resume").click();
  await assert.rejects(waitOperation(edge.page), /Original ZIP unavailable in the catalogue\. Choose the original file\./);
  check(await edge.page.locator("#recovery").isVisible() && !(await read(edge.page, "SCRIPTS/RF2/rf2.lua")).includes("1.1.0"),
    "Resume without the ZIP asks for it and changes nothing");
  await edge.page.locator("#repair-file").setInputFiles({ name: "fixture.zip", mimeType: "application/zip", buffer: Buffer.from(fixture) });
  check((await waitOperation(edge.page)).includes("Recovery") && await edge.page.locator("#recovery").isHidden(), "UI finishes the interrupted application with the ZIP");
  check((await read(edge.page, "SCRIPTS/RF2/rf2.lua")).includes("1.1.0"), "recovered package version verified");

  // A FAT card under Windows refused a file call with InvalidStateError for a moment after the file
  // was written. Chrome's own getFile() is made to refuse the first N calls for one file after each
  // write (on this card, real OPFS handles): the store retries up to three times and says so in the
  // page's activity log.
  const settling = async (count, error = "InvalidStateError") => {
    const before = (await edge.page.locator("#activity-text").textContent()).length;
    const outcome = await edge.page.evaluate(async ({ release, data, count, error }) => {
    const { BrowserCardStore, setRetryPauses } = await import("/app/browser-store.js");
    const { installPackage, resumeInstallation, pendingTransaction } = await import("/app/transaction.js");
    setRetryPauses([0, 0, 0]);
    const proto = FileSystemFileHandle.prototype, getFile = proto.getFile, createWritable = proto.createWritable;
    let left = 0, refused = 0;
    proto.createWritable = async function (...args) {
      const stream = await createWritable.apply(this, args), close = stream.close.bind(stream), name = this.name;
      stream.close = async () => { await close(); if (name === "test.lua") left = count; };
      return stream;
    };
    proto.getFile = async function () {
      if (this.name === "test.lua" && left > 0) { left--; refused++; throw new DOMException("An operation that depends on state cached in an interface object was made but the state had changed since it was read from disk.", error); }
      return getFile.call(this);
    };
    const store = new BrowserCardStore(await navigator.storage.getDirectory());
    let failure = null, resumed = false;
    try { await installPackage(store, release, new Uint8Array(data)); }
    catch (reason) { failure = reason.name + ": " + reason.message; }
    finally { proto.getFile = getFile; proto.createWritable = createWritable; setRetryPauses([100, 300, 1000]); }
    if (failure && await pendingTransaction(store)) { await resumeInstallation(store, new Uint8Array(data)); resumed = !await pendingTransaction(store); }
    return { failure, refused, resumed };
    }, { release: localRelease("lua-scripts", settleZip(count, error), "1.1.9"), data: Array.from(settleZip(count, error)), count, error });
    const log = (await edge.page.locator("#activity-text").textContent()).slice(before).split("\n");
    return { ...outcome, retries: log.map((line) => line.replace(/^\[.*?\] /, "")).filter((line) => line.startsWith("Retrying ")) };
  };
  // Each run brings other bytes for the file, so it is written (and refused) again.
  const settleZip = (count, error) => zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.1.9"', "SCRIPTS/RF2/MSP/test.lua": "settled code " + count + error });
  let settled = await settling(1);
  check(!settled.failure && settled.refused > 0 && settled.retries.length === settled.refused &&
    settled.retries.includes("Retrying read RFUPDATE/staging/SCRIPTS/RF2/MSP/test.lua: Chrome refused it with InvalidStateError (attempt 1 of 3)") &&
    await read(edge.page, "SCRIPTS/RF2/MSP/test.lua") === "settled code 1InvalidStateError", "a file Chrome refuses once after each write is read on a retry, logged");
  settled = await settling(3);
  check(!settled.failure && settled.retries.some((line) => line.endsWith("(attempt 3 of 3)")), "refused three times after a write, the file is still installed");
  settled = await settling(4);
  check(settled.failure?.startsWith("InvalidStateError: An operation that depends on state cached") && settled.retries.length === 3 && settled.resumed &&
    await read(edge.page, "SCRIPTS/RF2/MSP/test.lua") === "settled code 4InvalidStateError", "refused four times, the installation stops with the error and Resume finishes it");
  settled = await settling(1, "NotReadableError");
  check(settled.failure?.startsWith("NotReadableError") && settled.retries.length === 0 && settled.refused === 1, "any other DOMException is not retried");

  const en = JSON.parse(await readFile(new URL("../i18n/en.json", import.meta.url), "utf8"));
  // One local ZIP through the form: the SHA-256 field may stay empty, the version is read from the ZIP.
  const installLocal = async (bytes, sha = "", name = "local.zip") => {
    edge.page.dialogs = [];
    await edge.page.locator("#local-sha").fill(sha);
    await edge.page.locator("#local-file").setInputFiles({ name, mimeType: "application/zip", buffer: Buffer.from(bytes) });
    await edge.page.locator("#install-local").click();
    await edge.page.waitForFunction(() => !document.querySelector("#choose-card").disabled, undefined, { timeout: 240_000 });
    return { message: await edge.page.locator("#result").textContent(), found: await edge.page.locator("#local-found").textContent(),
      warning: await edge.page.locator("#local-found").evaluate((box) => box.classList.contains("warning")),
      error: await edge.page.locator("#result").evaluate((box) => box.classList.contains("error")) };
  };
  // On a 1366x768 laptop screen both install buttons are in view from the top of the page, with
  // the releases listed (test versions off, the default), as on a page just opened: without the outcome
  // of an installation above them.
  const size = edge.page.viewportSize();
  const testShown = await edge.page.locator("#include-test").isChecked();
  await edge.page.locator("#include-test").setChecked(false);
  await edge.page.setViewportSize({ width: 1366, height: 768 });
  await edge.page.evaluate(() => { document.querySelector("#action-bar").hidden = true; });
  await edge.page.evaluate(() => window.scrollTo(0, 0));
  const inView = (id) => edge.page.locator("#" + id).evaluate((item) => { const box = item.getBoundingClientRect(); return box.bottom > box.top && box.bottom <= window.innerHeight; });
  const downloadInView = await inView("install-selected");
  await edge.page.locator("#tab-local").click();
  check(downloadInView && await inView("install-local"), "at 1366x768 the install button of each source tab is in view");
  await fitsTablet(edge.page, "on the local ZIP tab", ["#local-form"]);
  await edge.page.setViewportSize(size);
  await edge.page.locator("#tab-download").click();
  await edge.page.locator("#include-test").setChecked(testShown);
  await edge.page.locator("#tab-local").click();
  check(await edge.page.locator("#local-version").count() === 0 && await edge.page.locator("#local-language").count() === 0,
    "the local ZIP form has no Version or Language field");
  check(!(await edge.page.locator("#local-sha").evaluate((field) => field.required)) &&
    (await edge.page.locator("#local-sha-hint").textContent()) === en["local.shaHint"], "the SHA-256 field is optional and says so");
  check(await edge.page.locator("#local-sha").evaluate((field) => { field.value = ""; field.focus(); return true; }) &&
    (await (async () => { const v = "sha256:" + "a".repeat(64); await edge.page.locator("#local-sha").fill(v);
      const got = await edge.page.locator("#local-sha").inputValue(); await edge.page.locator("#local-sha").fill(""); return got === v; })()),
    "a SHA-256 pasted with GitHub's sha256: prefix is not cut off by the field");
  const localBytes = zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.2.0" -- longer, so it is written' });
  await edge.page.locator("#debug-log").check();
  let local = await installLocal(localBytes, await sha256(localBytes));
  await edge.page.locator("#debug-log").uncheck();
  const steps = await edge.page.locator("#activity-text").textContent();
  check(/Local ZIP local\.zip: \d+ bytes, SHA-256 [0-9a-f]{64}/.test(steps) && steps.includes("Local ZIP: the entered SHA-256 matches") &&
    steps.includes("Install lua-scripts 1.2.0 (local.zip, ") && /reading the archive \| \d+ ms/.test(steps) &&
    steps.includes("Journal: phase staging") && steps.includes("stage SCRIPTS/RF2/rf2.lua: written") &&
    /place SCRIPTS\/RF2\/rf2\.lua: (moved|copied)/.test(steps) && /Verifying installation: \d+ files \| \d+ ms/.test(steps) &&
    /Cleanup: \d+ temporary files/.test(steps), "the debug log names every step of an installation with its file or count and duration");
  check(!local.error && local.message.includes("Local ZIP verified"), "local ZIP verifies and installs through form");
  check(local.found === "Package: Rotorflight Lua Scripts\nVersion: 1.2.0\n" + en["local.checkChecksum"] && edge.page.dialogs[0].includes("Rotorflight Lua Scripts 1.2.0"),
    "the package detected and the version read from the ZIP are shown before the confirmation and named in it");
  check(steps.includes("Local ZIP: no published release matches") && steps.includes("Local ZIP: layout candidates: lua-scripts") &&
    steps.includes("Local ZIP: package lua-scripts (layout)"), "the debug log names each step of the package detection");
  check(await read(edge.page, "SCRIPTS/RF2/settings.lua") === "pilot RF2 settings", "settings preserved through recovery and local ZIP");

  local = await installLocal(localBytes, "0".repeat(64));
  check(local.error && local.message === en["error.hashMismatch"] && edge.page.dialogs.length === 0, "a wrong SHA-256 is refused before any question");
  local = await installLocal(localBytes, "not a checksum");
  check(local.error && local.message === en["error.hashFormat"], "a malformed SHA-256 is refused");

  const unknownBytes = zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "9.9.9"' });
  edge.page.answerDialog = (dialog) => dialog.dismiss();
  local = await installLocal(unknownBytes);
  check(edge.page.dialogs.length === 1 && edge.page.dialogs[0].startsWith(en["local.unverified"]) && local.warning &&
    local.found === "Package: Rotorflight Lua Scripts\nVersion: 9.9.9\n" + en["local.unverified"], "an empty SHA-256 and no published release: the warning, then a confirmation");
  check(local.message === en["local.cancelled"] && (await read(edge.page, "SCRIPTS/RF2/rf2.lua")).includes("1.2.0") &&
    await read(edge.page, "RFUPDATE/transaction.json") === null, "cancelled there, nothing is installed");
  edge.page.answerDialog = undefined;
  local = await installLocal(unknownBytes);
  const unverifiedLog = await edge.page.locator("#activity-text").textContent();
  check(!local.error && local.message === en["local.doneUnverified"] && (await read(edge.page, "SCRIPTS/RF2/rf2.lua")).includes("9.9.9") &&
    unverifiedLog.includes(en["local.unverifiedShort"]) && !unverifiedLog.split("\n").at(-2).includes("verified and installed"),
    "confirmed, it installs and neither the result nor the log calls it verified");

  const published = byId("lua-scripts");
  const publishedBytes = new Uint8Array(await (await fetch(url + published.file)).arrayBuffer());
  local = await installLocal(publishedBytes, "", "renamed.zip");
  check(!local.error && local.message.includes("Local ZIP verified") && local.found.includes(en["local.checkOfficial"]) &&
    local.found.startsWith("Package: Rotorflight Lua Scripts\nVersion: " + published.version) && !edge.page.dialogs[0].includes(en["local.unverified"]),
    "an empty SHA-256 and a published release: treated as that release, without the warning");
  check((await read(edge.page, "SCRIPTS/RF2/rf2.lua")).includes(published.version), "the published release is on the card");
  check(await edge.page.locator("#local-found details.release-notes").count() === 1, "a local ZIP that is a published release shows that release's notes");

  const noVersion = zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": "return {}" });
  edge.page.answerDialog = (dialog) => dialog.dismiss();
  local = await installLocal(noVersion, await sha256(noVersion));
  check(local.found.startsWith("Package: Rotorflight Lua Scripts\nVersion: unknown") && edge.page.dialogs[0].includes("Rotorflight Lua Scripts unknown"),
    "a package that names no version is shown as unknown");
  await edge.page.locator("#local-sha").fill("a");
  check(await edge.page.locator("#local-found").isHidden(), "a changed checksum clears what was found for the earlier one");
  // The package comes from the ZIP: a suite ZIP is the suite, with no package chosen anywhere.
  local = await installLocal(zipFiles(suiteFiles));
  check(local.found.startsWith("Package: RFSuite for EdgeTX\nVersion: 1.0.0") && edge.page.dialogs[0].includes("RFSuite for EdgeTX 1.0.0") &&
    local.message === en["local.cancelled"], "a suite ZIP is detected as RFSuite for EdgeTX");
  const refusedLocal = async (bytes, text, label) => {
    const before = await read(edge.page, "SCRIPTS/RF2/rf2.lua");
    local = await installLocal(bytes);
    check(local.error && local.message === text && edge.page.dialogs.length === 0 && await edge.page.locator("#local-found").isHidden() &&
      await read(edge.page, "RFUPDATE/transaction.json") === null && await read(edge.page, "SCRIPTS/RF2/rf2.lua") === before, label);
  };
  await refusedLocal(zipFiles(ethosFiles), en["error.localOtherTab"].replace("{name}", "RFSuite for Ethos").replace("{system}", "Ethos"),
    "an Ethos ZIP on the EdgeTX tab is refused with the tab it belongs to, before any question, nothing written");
  await refusedLocal(zipFiles({ "README.md": "x", "docs/a.txt": "y" }), en["error.localUnknown"]
    .replace("{packages}", "RFSuite for EdgeTX, Rotorflight Lua Scripts, RFSuite for Ethos").replace("{found}", "README.md, docs"),
    "a ZIP that is no known package is refused naming what it holds");
  await refusedLocal(zipFiles({ ...suiteFiles, ...luaFiles }), en["error.localAmbiguous"].replace("{packages}", "RFSuite for EdgeTX, Rotorflight Lua Scripts"),
    "a ZIP that matches more than one package is refused");
  // The EdgeTX the radio runs (semver: in RADIO/radio.yml), as the desktop app advises on it: below
  // 2.11 a warning that the suite does not run, below 2.12.6 a quiet hint, else nothing.
  const fill = (key, values) => Object.entries(values).reduce((text, [name, value]) => text.replace("{" + name + "}", value), en[key]);
  const unsupported = (found) => fill("card.edgetxUnsupported", { found, floor: "2.11.0" });
  const advice = async (semver, board = "tx16smk3") => {
    await seed(edge.page, { "RADIO/radio.yml": "board: " + board + "\nsemver: " + semver + "\n" });
    await cardSelected(edge.page, "EdgeTX");
    await edge.page.waitForFunction((named) => named.every((text) => [...document.querySelectorAll("#card-details dd")].some((d) => d.textContent === text)), [semver, board]);
    const box = edge.page.locator("#card-advice");
    return { hidden: await box.isHidden(), text: await box.textContent(), warning: await box.evaluate((b) => b.classList.contains("warning")) };
  };
  for (const [semver, expected] of [ ["2.10.5", "unsupported"], ["2.11.0", "older"], ["2.12.5", "older"], ["2.12.6", null], ["3.0.0", null], ["2.12.6-nightly", null] ]) {
    const shown = await advice(semver);
    check(expected === "unsupported" ? !shown.hidden && shown.warning && shown.text === unsupported(semver) :
      expected === "older" ? !shown.hidden && !shown.warning && shown.text === fill("card.edgetxOlder", { found: semver, recommended: "2.12.6" }) :
      shown.hidden && shown.text === "", "EdgeTX " + semver + " on the card: " + (expected ?? "no advice"));
  }
  await advice("2.10.5");
  local = await installLocal(zipFiles(suiteFiles));
  check(edge.page.dialogs[0].endsWith("\n\n" + unsupported("2.10.5")) && local.message === en["local.cancelled"],
    "below EdgeTX 2.11 the confirmation for RFSuite for EdgeTX carries the warning");
  local = await installLocal(zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.3.0"' }));
  check(!edge.page.dialogs[0].includes(unsupported("2.10.5")), "the Lua Scripts are installed without it");
  await edge.page.locator("#tab-download").click();
  edge.page.dialogs = [];
  await choose(edge.page, "edgetx-suite");
  await edge.page.locator("#install-selected").click();
  await edge.page.waitForFunction(() => !document.querySelector("#choose-card").disabled);
  check(edge.page.dialogs[0]?.endsWith("\n\n" + unsupported("2.10.5")), "and so does the Download tab's confirmation");
  await advice("2.12.5");
  await edge.page.locator("#tab-local").click();
  local = await installLocal(zipFiles(suiteFiles));
  check(!edge.page.dialogs[0].includes(unsupported("2.12.5")) && !edge.page.dialogs[0].includes("EdgeTX 2.12.6 is recommended"), "from EdgeTX 2.11 on the confirmation has no warning");
  // A radio whose display the suite is not made for: a warning that names the Lua Scripts instead, in
  // the place of the one about EdgeTX, and in the confirmation. Installing stays possible.
  const small = (board, size) => fill("card.smallDisplay", { radio: board, size });
  for (const [board, semver, size] of [ ["gx10", "2.12.6", "320x240"], ["pocket", "2.10.5", "128x64"], ["tx15", "2.12.6", null] ]) {
    const shown = await advice(semver, board);
    check(size ? !shown.hidden && shown.warning && shown.text === small(board, size) : shown.hidden && shown.text === "", board + " on the card: " + (size ?? "no notice about its display"));
  }
  await advice("2.12.6", "gx10");
  local = await installLocal(zipFiles(suiteFiles));
  check(edge.page.dialogs[0].endsWith("\n\n" + small("gx10", "320x240")), "the confirmation for RFSuite for EdgeTX carries the notice about the display");
  check(await edge.page.locator("#card-advice").isVisible(), "the notice about the display is shown");
  await fitsTablet(edge.page, "with the notice about a small display", ["#card-advice"]);
  local = await installLocal(zipFiles({ ...luaFiles, "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.3.0"' }));
  check(!edge.page.dialogs[0].includes("320x240"), "the Lua Scripts are installed without it");
  await advice("2.12.6");
  edge.page.answerDialog = undefined;
  check(edge.errors.length === 0, "EdgeTX UI no uncaught errors");
  await edge.context.close();

  const ethos = await newContext();
  await ethos.page.locator("#activity-log summary").click();
  await seed(ethos.page, { "sdcard.cpuid": "marker", "scripts/rfsuite/main.lua": "local version = {major=0, minor=1, revision=0}", "scripts/other/main.lua": "other app", "models/model.bin": "pilot model" });
  await tab(ethos.page, "Ethos").click();
  await ethos.page.locator("#switch-ethos").click();
  await waitOperation(ethos.page);
  check(JSON.stringify(await ethos.page.evaluate(() => window.hidReport)) === "[0,129,105]", "mocked Ethos storage-mode report ID and payload");
  const order = await ethos.page.evaluate(() => [...document.querySelectorAll(".card-panel button:not([hidden])")].map((b) => b.id).filter((id) => id === "switch-ethos" || id === "choose-card"));
  check(JSON.stringify(order) === '["switch-ethos","choose-card"]' && (await ethos.page.locator("#switch-ethos").textContent()).startsWith("1.") &&
    (await ethos.page.locator("#choose-card").textContent()).startsWith("2."), "step 1 (storage mode) comes before step 2 (the drive)");
  await ethos.page.evaluate(() => window.fireHid("connect"));
  check((await ethos.page.locator("#ethos-state").textContent()).includes("debug mode"), "an Ethos radio in debug mode is shown");
  await ethos.page.evaluate(() => window.fireHid("disconnect"));
  check((await ethos.page.locator("#ethos-state").textContent()).includes("no longer in its debug mode"), "the radio leaving debug mode is shown");
  check(await ethos.page.locator("#card-hint").textContent() === (await readFile(new URL("../i18n/en.json", import.meta.url), "utf8").then(JSON.parse))["ethos.chooseNow"] &&
    await ethos.page.locator("#choose-card").evaluate((b) => b.classList.contains("attention")),
    "after the switch the card panel says to press Choose radio card and points at it");
  await tab(ethos.page, "EdgeTX").click();
  check(!(await ethos.page.locator("#card-hint").evaluate((hint) => hint.classList.contains("card-step"))) &&
    await ethos.page.locator("#card-hint").textContent() !== (await readFile(new URL("../i18n/en.json", import.meta.url), "utf8").then(JSON.parse))["ethos.chooseNow"] &&
    !(await ethos.page.locator("#choose-card").evaluate((b) => b.classList.contains("attention"))), "the Ethos step hint is not shown on the EdgeTX tab");
  await tab(ethos.page, "Ethos").click();
  check(await ethos.page.locator("#card-hint").evaluate((hint) => hint.classList.contains("card-step")), "and comes back on the Ethos tab");
  check(await ethos.page.locator('[data-capability="cardAccess"]').getAttribute("data-available") === "true" &&
    await ethos.page.locator('[data-capability="ethosSwitch"]').getAttribute("data-available") === "true", "the capability box lists card access and the Ethos switch");
  check(JSON.stringify(await ethos.page.evaluate(() => window.hidFilter)) === '[{"vendorId":1155,"productId":22352},{"vendorId":1155,"productId":22336}]', "Ethos chooser is filtered to the expected USB device");
  await cardSelected(ethos.page, "Ethos");
  await choose(ethos.page, "ethos-suite");
  await ethos.page.locator("#install-selected").click();
  check((await waitOperation(ethos.page)).includes("Installed 1 package"), "official Ethos package installs through UI");
  check((await read(ethos.page, "scripts/rfsuite/main.lua")).includes("major = " + byId("ethos-suite").version.split(".")[0]), "Ethos main script read back");
  check(await read(ethos.page, "scripts/other/main.lua") === "other app", "another Ethos app preserved");
  check(await read(ethos.page, "models/model.bin") === "pilot model", "Ethos model preserved");
  check(ethos.errors.length === 0, "Ethos UI no uncaught errors");
  // A long log: the page holds the last lines only, asks for the text's height a few times and not
  // once per line (which laid the whole text out again), and the saved log holds every line.
  const long = await ethos.page.evaluate(() => {
    const log = document.getElementById("activity-text"), box = document.getElementById("debug-log");
    const height = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
    let asked = 0;
    Object.defineProperty(log, "scrollHeight", { configurable: true, get() { asked++; return height.get.call(this); } });
    for (let i = 0; i < 1500; i++) box.click(); // each writes one line
    return new Promise((resolve) => setTimeout(() => resolve({ asked, shown: log.childNodes.length, text: log.textContent,
      atEnd: log.scrollTop + log.clientHeight >= height.get.call(log) - 2, note: !document.getElementById("log-earlier").hidden }), 400));
  });
  check(long.shown === 500 && long.note, "a long log shows its last 500 lines and says that Save log has them all");
  check(long.asked > 0 && long.asked < 100 && long.atEnd, "the text's height is not asked for with every line, and the log ends at its last line: " + long.asked);
  const longLog = ethos.page.waitForEvent("download");
  await ethos.page.locator("#save-log").click();
  const saved = await readFile(await (await longLog).path(), "utf8");
  const toggles = saved.split("\n").flatMap((line) => / Debug log (on|off)$/.exec(line)?.[1] ?? []);
  check(toggles.length === 1500 && toggles.every((state, i) => state === (i % 2 ? "off" : "on")) && saved.includes("Updater "),
    "the saved log holds every line in its order, the ones no longer shown too");
  check(long.text.split("\n").length === 501 && saved.endsWith(long.text), "the lines shown are the last ones of the saved log");
  await ethos.context.close();
  // The dashboard themes, from a copy of the page that carries what the page build publishes for the fixture themes.
  const themed = await mkdtemp(path.join(tmpdir(), "updater-themes-"));
  try {
    await cp(fileURLToPath(new URL("../dist/", import.meta.url)), themed, { recursive: true });
    const index = JSON.parse(await readFile(new URL("./themes/themes.json", import.meta.url), "utf8"));
    for (const theme of index.themes) await cp(fileURLToPath(new URL("./themes/repository/themes/" + theme.id, import.meta.url)), path.join(themed, "themes", index.commit, theme.id), { recursive: true });
    const publish = (value) => writeFile(path.join(themed, "themes.json"), JSON.stringify(value));
    await publish({ ...index, generatedAt: new Date().toISOString().replace(/\.\d+/, "") });
    const site = await serveSite(0, themed), requests = [];
    site.on("request", (request) => requests.push(request.url));
    const asked = () => requests.filter((address) => address.includes("theme") && !address.includes("/app/"));
    try {
      const context = await browser.newContext({ locale: "en-US" });
      await context.addInitScript(() => {
        Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: async () => navigator.storage.getDirectory() });
        // Every folder the page opens on the card, by its name.
        window.foldersOpened = [];
        const open = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
        FileSystemDirectoryHandle.prototype.getDirectoryHandle = function (name, options) { window.foldersOpened.push(name); return window.badFolder === name ? Promise.reject(new DOMException("bad sector", "NotReadableError")) : open.call(this, name, options); };
      });
      await context.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" }));
      const page = await context.newPage(), errors = [], questions = [];
      let answer = true, meanwhile = async () => {}; // what happens while a question is open
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("dialog", async (dialog) => { questions.push(dialog.message()); await meanwhile(); await (answer ? dialog.accept() : dialog.dismiss()); });
      const same = (one, other) => JSON.stringify(one) === JSON.stringify(other);
      const address = "http://127.0.0.1:" + site.address().port + "/", ready = () => page.waitForFunction(() => !document.querySelector("#choose-card").disabled);
      await page.goto(address); await ready();
      const mine = "SCRIPTS/RFSUITE/user/dashboard/";
      await seed(page, { "RADIO/radio.yml": "board: tx16smk3\nsemver: 2.12.6\n", "SCRIPTS/TOOLS/rfsuite.lua": "/SCRIPTS/RFSUITE/core", "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 0\n",
        "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "de"', [mine + "mine/init.lua"]: "the pilot's own theme" });
      const fold = page.locator("#experimental"), box = page.locator("#show-themes"), panel = page.locator("#themes"), test = page.locator("#include-test");
      const tick = async (on) => { if (!await box.isVisible()) await fold.locator("summary").click(); await box.setChecked(on); };
      const chooseCard = async () => { await page.locator("#choose-card").click(); await waitOperation(page); };
      const visible = async () => (await page.locator("body").innerText()).toLowerCase().includes("theme");

      // Off, as the page comes: a whole installation, and not a word, a request or a look at the card.
      const zip = zipFiles(suiteFiles), install = async () => {
        await page.locator("#tab-local").click();
        await page.locator("#local-file").setInputFiles({ name: "local.zip", mimeType: "application/zip", buffer: Buffer.from(zip) });
        await page.locator("#install-local").click(); await waitOperation(page);
        await page.locator("#tab-download").click();
      };
      await page.evaluate(() => { window.foldersOpened.length = 0; });
      await chooseCard(); await install();
      await test.check();
      check(!await visible() && await panel.evaluate((element) => element.hidden && !element.childNodes.length), "the page does not mention themes, with test versions neither");
      check(await fold.locator("summary").textContent() === EN["experimental.title"] && await fold.evaluate((element) => element === document.querySelector("main").lastElementChild && !element.open), "at its end stands a closed fold");
      await fold.locator("summary").click();
      check(same(await fold.locator("label").allTextContents(), [" " + EN["themes.title"]]) && !await box.isChecked() && await panel.isHidden(), "which holds the one tick for them, off");
      await chooseCard(); await install(); await test.uncheck();
      check(asked().length === 0 && !(await page.evaluate(() => window.foldersOpened)).includes("dashboard"), "while it is off no list is asked for, and the pilot's themes are not looked at");
      check(!/theme/i.test(await page.locator("#activity-text").textContent()), "nor does the log mention them");
      await page.locator("#tab-ethos").click();
      check(await fold.isHidden(), "the Ethos tab does not have it"); await page.locator("#tab-edgetx").click();

      // On: the page has what is on the card, the dialog all there are to choose from.
      await seed(page, { "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 0\n", "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "de"' });
      await chooseCard(); await tick(true);
      const escape = async () => { // the dialog is taken from the page a moment after it has closed
        const open = await page.locator("dialog").count(); await page.keyboard.press("Escape");
        await page.waitForFunction((open) => document.querySelectorAll("dialog").length < open, open);
      };
      const dialogs = page.locator("dialog"), top = dialogs.last(), item = (id) => page.locator('.theme-item[data-theme="' + id + '"]'), row = (id) => panel.locator('[data-theme="' + id + '"]');
      const pick = panel.locator(".theme-buttons button").first(), actions = () => top.locator(".theme-buttons button").allTextContents(), tags = () => top.locator(".theme-tag").allTextContents();
      const said = (locator) => locator.evaluate((element) => [...element.querySelectorAll("b, .muted, .theme-by, .theme-state, .primary")].map((part) => part.textContent).join("|"));
      const rows = () => panel.evaluate((element) => [...element.querySelectorAll(".theme-row")].map((one) => one.dataset.theme + ": " + [...one.querySelectorAll(".muted, .theme-state, .primary")].map((part) => part.textContent).join(", ")));
      const closeAll = async () => { while (await dialogs.count()) await escape(); };
      const pairs = (list) => top.locator(list).evaluate((list) => Object.fromEntries([...list.querySelectorAll("dt")].map((name) => [name.textContent, name.nextElementSibling.textContent])));
      const facts = () => pairs(".theme-facts"), news = async () => await top.locator("h3").count() ? [await top.locator("h3").textContent(), Object.keys(await pairs(".theme-news")).join(" ")] : [];
      const press = async (id, name) => { if (!await dialogs.count()) { await pick.click(); await item(id).click(); } await top.getByRole("button", { name, exact: true }).click(); await page.waitForFunction(() => !document.querySelector("#choose-card").disabled); };
      await page.waitForFunction(() => document.querySelector("#themes .theme-buttons button:not(:disabled)")); // the list and the card
      check(same(await rows(), []) && (await panel.textContent()).includes(EN["themes.none"]) && same(await panel.locator("button").allTextContents(), [EN["themes.choose"]]) && await dialogs.count() === 0, "with no theme of the list on the card the page has one line and one button, and does not name the pilot's own");
      await pick.click();
      check(await said(item("demo-tiles")) === "Demo Tiles||Example Rotorflight" && await said(item("demo-gauge")) === "Demo Gauge||Example" && await said(item("demo-later")) === "Demo Later|Not compatible|Example",
        "the dialog lists every theme with who publishes it and its state; only the maintained one has the mark of Rotorflight");
      check(await item("demo-tiles").locator("img").first().evaluate(async (image) => { await image.decode(); return image.naturalWidth === 480; }) && asked().filter((entry) => entry.includes("inflight")).length === 0, "each has one picture there; the others are not loaded yet");
      await item("demo-tiles").click();
      await page.waitForFunction(() => [...document.querySelectorAll("dialog .theme-pictures img")].filter((image) => image.naturalWidth).length === 3);
      check(same(await facts(), { Publisher: "Example Rotorflight", Version: "1.1.0", "Tested with": "0.3.0 (snapshot)", Screens: "800x480, 480x320, 480x272", Size: Math.ceil(index.themes.find((one) => one.id === "demo-tiles").size / 1024) + " KB" }) &&
        same(await top.locator("figcaption").allTextContents(), ["before the flight", "in flight", "after the flight"]) && same(await tags(), []) && same(await actions(), ["Install"]), "a press on it opens the details: three pictures, the facts and the button");
      const demo = index.themes.find((one) => one.id === "demo-tiles"), words = await top.locator(".theme-body > p").allTextContents();
      check(same(words, [demo.description, demo.about]) && same(await news(), [EN["themes.new"], "1.1.0 1.0.10 1.0.9"]) && (await pairs(".theme-news"))["1.1.0"] === demo.changes[0].text && await top.locator("dd i, p b").count() === 0,
        "with what to expect and the last changes, as they stand and never as a part of the page");
      await top.getByRole("button", { name: "Back" }).click(); await page.waitForFunction(() => document.querySelectorAll("dialog").length === 1); await item("demo-gauge").click();
      check(same(await tags(), ["Not tested with 0.3.0 (snapshot)", "Partly English"]) && same(await actions(), ["Install"]), "one that is not tested with this RFSuite can be installed and says so in two words");
      check(await top.locator(".theme-body > p").count() === 1 && same(await news(), [EN["themes.new"], "0.9.2"]), "each of the two stands there where the theme has it");
      await escape(); await item("demo-later").click();
      check(same(await news(), []), "and nothing where it has none");
      check(same(await tags(), ["Not compatible: needs a newer RFSuite than 0.3.0 (snapshot)"]) && same(await actions(), []), "one that needs a newer RFSuite cannot be installed");
      await escape();
      check(await dialogs.count() === 1 && await page.evaluate(() => document.activeElement.dataset.theme) === "demo-later", "Escape closes the details first and leads back to the row in the list");
      await escape();
      check(await dialogs.count() === 0 && await pick.evaluate((button) => button === document.activeElement), "then the list, back to its button");
      await pick.click(); await item("demo-tiles").click(); await top.getByRole("button", { name: "Close" }).click(); await page.waitForFunction(() => !document.querySelector("dialog"));
      check(await dialogs.count() === 0, "the close button of the details closes both");

      await pick.click(); await item("demo-tiles").click(); await page.evaluate(() => document.querySelector("#refresh-catalog").click());
      await page.waitForFunction(() => !document.querySelector("#choose-card").disabled && document.querySelector("#themes .theme-buttons button:not(:disabled)"));
      check(await dialogs.count() === 0, "nor does one outlive the list it shows");

      // A long list on a phone, in every language: nothing cut off, the way back leads to the same place.
      const longest = { ...index.themes[0], id: "demo-longest", name: "W".repeat(24), version: "123456.123456.123456", description: "W".repeat(20) + " w".repeat(50), maintainers: ["A-Name-As-Long-As-They-Can-Be-On-GitHub1", "Another-Example"], maintained: true,
        about: "W".repeat(60) + " w".repeat(270), changes: [{ version: "123456.123456.123456", text: "W".repeat(40) + " w".repeat(80) }] };
      await cp(path.join(themed, "themes", index.commit, index.themes[0].id), path.join(themed, "themes", index.commit, longest.id), { recursive: true });
      await publish({ ...index, generatedAt: new Date().toISOString().replace(/\.\d+/, ""), themes: [...index.themes, longest, ...Array.from({ length: 20 }, (_, at) => ({ ...index.themes[0], id: "demo-more-" + at, name: "More " + at }))] });
      await tick(false); await tick(true); await page.waitForFunction(() => document.querySelector("#themes .theme-buttons button:not(:disabled)"));
      await page.setViewportSize({ width: 390, height: 700 });
      for (const [code, texts] of Object.entries(languages)) {
        await speak(page, code); await page.waitForFunction(() => document.querySelector("#themes .theme-buttons button:not(:disabled)"));
        await pick.click(); const cut = await cutOff(page, 390);
        check((await top.locator("h2").textContent()) === texts["themes.choose"] && (await said(item("demo-later"))).includes("|" + texts["themes.state.incompatible"] + "|"), code + ": the list is in the page's language");
        const whole = await top.evaluate((dialog) => { const at = dialog.getBoundingClientRect(); return at.width === innerWidth && at.height === innerHeight; });
        await item("demo-more-15").scrollIntoViewIfNeeded(); const place = await top.locator(".theme-body").evaluate((body) => body.scrollTop);
        check(whole && place > 300 && await top.getByRole("button", { name: texts["themes.close"] }).isVisible() && await page.evaluate(() => document.querySelector(".theme-close").getBoundingClientRect().top >= 0), code + ": on a phone the list fills the window, scrolls by itself, and its close button stays");
        await item("demo-more-15").click(); await escape();
        check(await top.locator(".theme-body").evaluate((body) => body.scrollTop) === place && await page.evaluate(() => document.activeElement.dataset.theme) === "demo-more-15", code + ": back in the list at the same place");
        for (const id of ["demo-longest", "demo-later", "demo-gauge"]) {
          await item(id).click(); cut.push(...await cutOff(page, 390));
          check(same(Object.keys(await facts()), ["publisher", "version", "tested", "screens", "size"].map((key) => texts["themes." + key])), code + ": the facts of " + id);
          await escape();
        }
        check(cut.length === 0, code + ": nothing of it is cut off on a phone" + (cut.length ? ": " + cut.join("; ") : "")); await closeAll();
      }
      await page.setViewportSize({ width: 1280, height: 720 }); await speak(page, "en");
      await fitsTablet(page, "with the list of themes", ["dialog", '.theme-item[data-theme="demo-longest"]'], { prepare: async () => { await closeAll(); await pick.click(); } }); await closeAll();
      await fitsTablet(page, "with the details of a theme", ["dialog .theme-pictures"], { prepare: async () => { await closeAll(); await pick.click(); await item("demo-longest").click(); } }); await closeAll();
      await publish({ ...index, generatedAt: new Date().toISOString().replace(/\.\d+/, "") }); await tick(false); await tick(true); await page.waitForFunction(() => document.querySelector("#themes .theme-buttons button:not(:disabled)"));

      // Installed and removed.
      answer = false; await press("demo-tiles", "Install");
      check(await read(page, mine + "demo-tiles/init.lua") === null && await dialogs.count() === 2 && await page.evaluate(() => document.activeElement.textContent) === "Install", "nothing is installed without a yes, and the details stay open");
      await page.evaluate(() => { // how many dialogs are open when the first file of a theme is asked for
        const ask = window.fetch; window.fetch = (...args) => { if (String(args[0]).includes("/radio/")) window.openThen ??= document.querySelectorAll("dialog[open]").length; return ask(...args); };
      });
      answer = true; await press("demo-tiles", "Install"); await waitOperation(page);
      check(await page.evaluate(() => window.openThen) === 0, "both dialogs are closed before the first file of the theme is asked for");
      await page.waitForFunction(() => !document.querySelector("dialog"));
      check((await read(page, mine + "demo-tiles/preflight.lua")).includes('title = "EMPFANG AUSSEN"') && JSON.parse(await read(page, mine + "demo-tiles/installed.json")).state === "installed", "a theme is installed with its texts in the suite's language");
      check(await dialogs.count() === 0 && (await page.locator("#result").textContent()).startsWith("Theme Demo Tiles 1.1.0 installed.") && same(await rows(), ["demo-tiles: 1.1.0, Up to date"]) && (await panel.locator(".section-head").textContent()).includes("1 on the card"),
        "the dialogs are closed, the page says so and has the theme now");
      check(await pick.evaluate((button) => button === document.activeElement), "and the focus is on the button that opens the list");
      await page.reload(); await ready(); await chooseCard(); await row("demo-tiles").waitFor();
      check(await box.isChecked(), "the switch is remembered");
      await seed(page, { [mine + "demo-gauge/init.lua"]: "the pilot's own gauge" }); await chooseCard();
      await pick.click(); check(await said(item("demo-gauge")) === "Demo Gauge|Your own theme|Example" && await said(item("demo-tiles")) === "Demo Tiles|Installed|Example Rotorflight", "the list says what is on the card"); await closeAll();
      answer = false; questions.length = 0; await press("demo-gauge", "Install");
      check(questions[0].startsWith("The folder demo-gauge on the card holds a theme that the updater did not install") && await read(page, mine + "demo-gauge/init.lua") === "the pilot's own gauge" && same(await actions(), ["Install"]) && !(await rows()).some((one) => one.startsWith("demo-gauge")),
        "a theme of the pilot's own under that name is asked about, kept, and not offered for removal");
      // Another tab puts a file there while the question is open: the yes was not for that.
      const other = await context.newPage(); await other.goto(address);
      answer = true; meanwhile = () => seed(other, { [mine + "demo-gauge/new.lua"]: "came meanwhile" }); await press("demo-gauge", "Install"); meanwhile = async () => {};
      check((await page.locator("#result").textContent()).includes("The theme's folder has changed") && await read(page, mine + "demo-gauge/init.lua") === "the pilot's own gauge" && await read(page, mine + "demo-gauge/new.lua") === "came meanwhile",
        "a yes is only for what was there when it was asked");
      // The suite changes in the other tab while the theme is prepared for the one that was there.
      const locale = "SCRIPTS/RFSUITE/core/lib/system_locale.lua";
      meanwhile = () => seed(other, { [locale]: 'local BAKED = "en"' }); await press("demo-gauge", "Install"); meanwhile = async () => {};
      check((await page.locator("#result").textContent()).includes("RFSuite on the card has changed") && await read(page, mine + "demo-gauge/init.lua") === "the pilot's own gauge", "nor is a theme installed for a suite that is no longer there");
      await seed(page, { [locale]: 'local BAKED = "de"' }); await other.close(); await chooseCard();
      await press("demo-gauge", "Install"); await waitOperation(page);

      // Updates: one has its button, two also one for all, which asks once and stops at the first that fails.
      const raised = (...ids) => publish({ ...index, generatedAt: new Date().toISOString().replace(/\.\d+/, ""), themes: index.themes.map((theme) => ids.includes(theme.id) ? { ...theme, version: "3.0.0", changes: [{ version: "3.0.0", text: "New." }, { version: "2.0.0", text: "Also new." }, ...theme.changes] } : theme) });
      const again = async () => { await tick(false); await tick(true); await page.waitForFunction(() => document.querySelector("#themes .theme-buttons button:not(:disabled)")); };
      const all = panel.getByRole("button", { name: EN["themes.updateAll"], exact: true });
      await raised("demo-tiles"); await again();
      check(same(await rows(), ["demo-tiles: 1.1.0 → 3.0.0, Update", "demo-gauge: 0.9.2, Up to date"]) && await all.count() === 0, "a theme with an update is first, and its row has the button for it");
      await row("demo-tiles").locator(".theme-open").click();
      check(same(await news(), [EN["themes.newSince"].replace("{version}", "1.1.0"), "3.0.0 2.0.0"]), "its details say what is new since the version on the card, and nothing older"); await closeAll();
      await raised("demo-tiles", "demo-gauge"); await again();
      check(await all.count() === 1, "two updates have a button for all");
      await fitsTablet(page, "with updates for themes on the card", ["#themes", '.theme-row[data-theme="demo-tiles"]']);
      await page.setViewportSize({ width: 390, height: 844 }); const cut = [];
      for (const code of Object.keys(languages)) { await speak(page, code); cut.push(...await cutOff(page, 390)); }
      check(cut.length === 0, "nor is anything of them cut off on a phone" + (cut.length ? ": " + cut.join("; ") : ""));
      await page.setViewportSize({ width: 1280, height: 720 }); await speak(page, "en");
      await seed(page, { [mine + "demo-tiles/extra.lua"]: "added by hand" }); // the second of the two: its answer is its own
      answer = false; questions.length = 0; await all.click(); await ready();
      check(questions.length === 1 && questions[0] === "Files of the theme Demo Tiles on the card were changed, added or deleted by hand. These changes will be lost.\n\nUpdate 2 themes on ? Keep the card connected.\n\nDemo Gauge 0.9.2 → 3.0.0\nDemo Tiles 1.1.0 → 3.0.0" &&
        await read(page, mine + "demo-tiles/extra.lua") === "added by hand", "it asks once, about all of them and what would be lost, and a no leaves them");
      await page.evaluate(() => {
        window.openFile = FileSystemDirectoryHandle.prototype.getFileHandle;
        FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) { return name === "tiles.lua" && options?.create ? Promise.reject(new Error("no room for tiles.lua")) : window.openFile.call(this, name, options); };
      });
      answer = true; await all.click(); await ready();
      check((await page.locator("#result").textContent()).includes("no room for tiles.lua") && same(await rows(), ["demo-gauge: 3.0.0, Up to date", "demo-tiles: 3.0.0, Not finished"]) && await read(page, mine + "demo-tiles/extra.lua") === null,
        "a failure ends it: the theme before is updated, the one it happened in is named as not finished");
      await page.evaluate(() => { FileSystemDirectoryHandle.prototype.getFileHandle = window.openFile; });
      await row("demo-tiles").locator(".theme-open").click();
      check(await dialogs.count() === 1 && await top.getByRole("button", { name: "Back" }).count() === 0 && same(await tags(), ["Not finished: install it again"]) && same(await actions(), ["Install", "Remove"]), "a press on its row opens the details, without a way back to a list that was not open");
      await press("demo-tiles", "Install"); await waitOperation(page);
      check(same(await rows(), ["demo-gauge: 3.0.0, Up to date", "demo-tiles: 3.0.0, Up to date"]), "installed again it is finished");
      await publish({ ...index, generatedAt: new Date().toISOString().replace(/\.\d+/, ""), themes: index.themes.map((theme) => ({ ...theme, version: "4.0.0" })) }); await again();
      await all.click(); await waitOperation(page);
      check(await page.locator("#result").textContent() === "2 themes updated." && same(await rows(), ["demo-gauge: 4.0.0, Up to date", "demo-tiles: 4.0.0, Up to date"]), "all are updated");

      // With an RFSuite that is no published release nobody has looked for an update.
      const build = "SCRIPTS/RFSUITE/core/build.txt"; await seed(page, { [build]: "0123456789abcdef-0.3.0-master-0123456789ab" }); await chooseCard();
      check(same(await rows(), ["demo-gauge: 4.0.0, Installed", "demo-tiles: 4.0.0, Installed"]), "beside an RFSuite built from source a theme is installed, not up to date");
      await row("demo-tiles").locator(".theme-open").click();
      check((await top.locator("p.muted").textContent()).includes("is not a published version") && same(await actions(), ["Remove"]), "its details say why nothing can be installed");
      await box.evaluate((input) => input.click()); await page.waitForFunction(() => !document.querySelector("dialog"));
      check(await panel.isHidden(), "switched off, the dialog goes with the panel");
      await seed(page, { [build]: "0123456789abcdef-0.3.0\n" }); await tick(true); await chooseCard(); await row("demo-tiles").waitFor(); // the list is there too

      // With an RFSuite whose language cannot be read nothing is offered that the writer would refuse: there is an update.
      await publish({ ...index, generatedAt: new Date().toISOString().replace(/\.\d+/, ""), themes: index.themes.map((theme) => ({ ...theme, version: "5.0.0" })) }); await again();
      check(await all.count() === 1, "two themes have an update");
      await page.evaluate(() => {
        window.readFile = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = function () { return this.name === "system_locale.lua" ? Promise.reject(new DOMException("bad sector", "NotReadableError")) : window.readFile.call(this); };
      });
      await chooseCard();
      check(same(await rows(), ["demo-gauge: 4.0.0, Installed", "demo-tiles: 4.0.0, Installed"]) && await all.count() === 0 && (await panel.textContent()).includes(EN["themes.uncertainSuite"]), "beside an RFSuite whose language cannot be read, the page says so");
      await row("demo-tiles").locator(".theme-open").click();
      check((await top.locator("p.muted").textContent()) === EN["themes.uncertainSuite"] && same(await actions(), ["Remove"]), "and a theme can only be removed"); await closeAll();
      await page.evaluate(() => { FileSystemFileHandle.prototype.getFile = window.readFile; }); await chooseCard(); await row("demo-tiles").waitFor();

      // One that is no longer in the list, and the removal.
      await publish({ ...index, generatedAt: new Date().toISOString().replace(/\.\d+/, ""), themes: index.themes.filter((theme) => theme.id !== "demo-tiles") }); await again();
      check(same(await rows(), ["demo-gauge: 4.0.0, Up to date", "demo-tiles: 4.0.0, No longer offered"]), "a theme that is no longer offered stays on the page");
      await pick.click(); check(await item("demo-tiles").count() === 0, "and is not in the list to choose from"); await closeAll();
      await row("demo-tiles").locator(".theme-open").click();
      check(same(await facts(), { Version: "4.0.0" }) && same(await actions(), ["Remove"]) && await top.locator("img").count() === 0, "its details have what the card says, and the button to remove it");
      await closeAll(); await seed(page, { [mine + "demo-tiles/installed.json"]: (await read(page, mine + "demo-tiles/installed.json")).replace('"installed"', '"installing"') }); await chooseCard();
      await row("demo-tiles").locator(".theme-open").click();
      check(same(await tags(), ["Not finished", "No longer offered"]) && same(await actions(), ["Remove"]), "one that is not finished either is not asked to be installed");
      // Cancel while the folder is read for the question: nothing is asked and nothing goes.
      await page.evaluate(() => {
        const read = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = async function () { if (this.name === "installed.json") { FileSystemFileHandle.prototype.getFile = read; document.querySelector("#cancel-action").click(); } return read.call(this); };
      });
      questions.length = 0; await top.getByRole("button", { name: "Remove", exact: true }).click(); await ready();
      check(questions.length === 0 && await page.locator("#progress-label").textContent() === EN["status.stopped"] && await read(page, mine + "demo-tiles/installed.json") !== null, "a removal can be cancelled before it is asked about");
      await closeAll(); await row("demo-tiles").locator(".theme-open").click();
      await press("demo-tiles", "Remove"); await waitOperation(page);
      check(await page.locator("#progress-label").textContent() === EN["themes.done"] && await page.locator("#result").textContent() === "Theme Demo Tiles removed.", "a removal does not end as an installation");
      check(await read(page, mine + "demo-tiles/installed.json") === null && await read(page, mine + "mine/init.lua") === "the pilot's own theme", "a theme is removed, the pilot's own stay");
      await tick(false);
      check(await panel.evaluate((element) => element.hidden && !element.childNodes.length) && await dialogs.count() === 0, "switched off, the panel is gone");

      await page.evaluate(() => { // the connection is lost once
        const ask = window.fetch, wait = window.setTimeout; window.lists = 0;
        window.fetch = (...args) => {
          if (!String(args[0]).endsWith("themes.json") || ++window.lists > 1) return ask(...args);
          // The pause of a second before the next try ends when the check says so.
          window.setTimeout = (work, time, ...rest) => { if (time !== 1000) return wait(work, time, ...rest); window.setTimeout = wait; window.nextTry = work; return 0; };
          return Promise.reject(new TypeError("lost"));
        };
      });
      await tick(true); await page.waitForFunction(() => window.nextTry); await tick(false);
      await page.evaluate(() => { window.nextTry(); return new Promise((resolve) => setTimeout(resolve, 100)); });
      check(await page.evaluate(() => window.lists) === 1 && await panel.isHidden(), "switched off meanwhile, the list is not tried again");
      await tick(true); await pick.waitFor(); check(await page.evaluate(() => window.lists) === 2, "on again, it comes"); await tick(false);

      // Without a list, and with an old and empty one.
      await rm(path.join(themed, "themes.json")); await page.evaluate(() => localStorage.setItem("updater.themes", "1")); await page.reload(); await ready();
      await page.waitForFunction((text) => document.querySelector("#themes").textContent.includes(text), EN["themes.failed"].split("{")[0]);
      check(await page.locator("#install-selected").isVisible() && (await page.locator("#catalog-state").textContent()).startsWith(EN["catalogue.hosted"]), "a list that cannot be loaded is said in its place, and the packages are there");
      await page.evaluate(() => { window.badFolder = "dashboard"; }); await chooseCard();
      check(same(await rows(), []), "themes that cannot be read are not shown");
      await page.evaluate(() => { window.badFolder = ""; }); await tick(false); await tick(true);
      await page.waitForFunction(() => document.querySelector(".theme-row .theme-open:not(:disabled)"));
      check(same(await rows(), ["demo-gauge: 4.0.0, Installed"]) && await panel.getByRole("button", { name: EN["themes.choose"] }).count() === 0, "switched off and on they are read again, and without a list those on the card are shown");
      await row("demo-gauge").locator(".theme-open").click();
      // Another updater puts another version there meanwhile: nothing is asked about it, and it is shown.
      const theirs = (await read(page, mine + "demo-gauge/installed.json")).replace('"4.0.0"', '"5.0.0"'); await seed(page, { [mine + "demo-gauge/installed.json"]: theirs });
      questions.length = 0; await press("demo-gauge", "Remove"); await ready();
      check(questions.length === 0 && (await page.locator("#result").textContent()).includes("folder has changed") && await read(page, mine + "demo-gauge/installed.json") === theirs && same(await rows(), ["demo-gauge: 5.0.0, Installed"]),
        "an installation the pilot has not seen is not removed");
      await row("demo-gauge").locator(".theme-open").click();
      check(same(await facts(), { Version: "5.0.0" }) && same(await actions(), ["Remove"]) && same(await tags(), []), "and can be removed");
      await press("demo-gauge", "Remove"); await waitOperation(page);
      check(await read(page, mine + "demo-gauge/installed.json") === null && same(await rows(), []), "without the list too");
      await publish({ ...index, themes: [], generatedAt: "2026-01-02T12:00:00Z" });
      await panel.getByRole("button", { name: EN["themes.retry"] }).click();
      await page.waitForFunction((text) => document.querySelector("#themes").textContent.includes(text), EN["themes.empty"]);
      check((await panel.textContent()).includes("Newer themes may be missing"), "an empty list says so, and an old one its date");
      check(errors.length === 0, "the themes: no uncaught errors" + errors.join("; "));
      await context.close();
    } finally { await new Promise((resolve) => site.close(resolve)); }
  } finally { await rm(themed, { recursive: true, force: true }); }
  console.log(channel + ": " + checks + " UI checks passed (OPFS only).");
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
