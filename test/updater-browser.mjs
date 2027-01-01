import assert from "node:assert/strict";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { serveSite } from "../tools/serve-site.mjs";
import { sha256 } from "../dist/app/hash.js";
import { compareVersions } from "../dist/app/selection.js";
import { preparePackage } from "../dist/app/prepare.js";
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
      const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block" });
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
      const panel = page.locator("#themes"), test = page.locator("#include-test"), install = page.locator("#install-selected");
      const chooseCard = async () => { await page.locator("#choose-card").click(); await waitOperation(page); };
      const listed = () => page.waitForFunction((loading) => { const here = document.querySelector("#themes"); return here && !here.textContent.includes(loading); }, EN["themes.loading"]);
      const loads = async () => { await page.locator("#refresh-catalog").click(); await ready(); await listed(); };
      const now = () => new Date().toISOString().replace(/\.\d+/, "");
      // The dialog on top, and a theme where it can be reached: in the open dialog of the further ones, else below the suite.
      const dialogs = page.locator("dialog").last(), row = (id) => page.locator('[data-theme="' + id + '"]').last(), tick = (id) => row(id).locator("input");
      const lines = () => panel.locator(":scope > p").allTextContents();
      const rowsIn = (place) => place.evaluate((element) => [...element.querySelectorAll(".theme-row")].map((one) => one.dataset.theme + ": " + [...one.querySelectorAll(".theme-by, .theme-says, .theme-state, :scope > button.secondary")].map((part) => part.textContent.trim()).join("; "))), rows = () => rowsIn(panel);
      const add = async () => { await panel.locator(".theme-add").click(); await page.locator("dialog .theme-list").waitFor(); };
      const further = async () => { await add(); const found = await rowsIn(dialogs); await escape(); return found; };
      const pick = async (...ids) => { await add(); for (const id of ids) await tick(id).check(); await escape(); };
      const actions = () => dialogs.locator(".theme-buttons button").allTextContents(), tags = () => dialogs.locator(".theme-tag").allTextContents();
      const pairs = (list) => dialogs.locator(list).evaluate((list) => Object.fromEntries([...list.querySelectorAll("dt")].map((name) => [name.textContent, name.nextElementSibling.textContent])));
      const facts = () => pairs(".theme-facts"), news = async () => await dialogs.locator("h3").count() ? [await dialogs.locator("h3").textContent(), Object.keys(await pairs(".theme-news")).join(" ")] : [];
      const details = async (id) => { if (!await row(id).count()) await add(); await row(id).locator(".theme-open").click(); await page.locator("dialog .theme-facts").waitFor(); };
      const back = async () => { const open = await page.locator("dialog").count(); await page.keyboard.press("Escape"); await page.waitForFunction((open) => document.querySelectorAll("dialog").length === open - 1, open); };
      const escape = async () => { while (await page.locator("dialog").count()) await back(); };
      const focused = () => page.evaluate(() => document.activeElement.dataset.focus);
      const press = async (id, name) => { if (!await dialogs.count()) await details(id); await dialogs.getByRole("button", { name, exact: true }).click(); if (name !== "Remove") { await page.waitForFunction(() => !document.querySelector("dialog .theme-facts")); await escape(); } await ready(); };
      const ticked = () => panel.evaluate((element) => [...element.querySelectorAll(".theme-row input:checked")].map((one) => one.closest(".theme-row").dataset.theme));
      const go = async () => { questions.length = 0; await install.click(); await ready(); return page.locator("#result").textContent(); };

      // As the page opens: no card, nothing to tick, and what an older page stored about them counts for nothing.
      await page.evaluate(() => localStorage.setItem("updater.themes", "0")); await page.reload(); await ready(); await listed();
      check(await panel.evaluate((element) => element.previousElementSibling.dataset.package === "edgetx-suite" && element.nextElementSibling.dataset.package === "lua-scripts"), "the themes stand right below their suite, without a tick for them");
      check(same(await lines(), [EN["themes.noCard"]]) && same(await rows(), []), "without a card one line says so");
      await add(); check(same(await rowsIn(dialogs), ["demo-gauge: 0.9.2 | Example", "demo-later: 2.0.0 | Example", "demo-tiles: 1.1.0 | Example Rotorflight"]) && await dialogs.locator("input:enabled").count() === 0 && await dialogs.locator("p.muted").textContent() === EN["themes.noCard"],
        "those of the list can be looked at, and none can be ticked"); await escape();
      check(await page.locator("details.help").count() === 1, "and the page has no fold for them");
      await page.locator("#tab-ethos").click(); check(await panel.isHidden(), "the Ethos tab does not have them"); await page.locator("#tab-edgetx").click();
      await chooseCard();
      check(same(await lines(), [EN["themes.none"]]) && same(await rows(), []) && await panel.locator("button").count() === 1, "with a card that has none of the updater's one line says so, above the one button");
      await add(); check(await dialogs.locator("p.muted").textContent() === 'Tick the themes you want. "Install selection" then installs them.' && same(await rowsIn(dialogs), ["demo-gauge: 0.9.2 | Example; Partly English", "demo-later: 2.0.0 | Example; Not compatible: needs a newer RFSuite than 0.3.0 (snapshot)", "demo-tiles: 1.1.0 | Example Rotorflight"]),
        "each says who publishes it and what does not fit; only the maintained one has the mark, and the pilot's own is not named");
      check(same(await ticked(), []) && await dialogs.locator("input:enabled").count() === 2 && await tick("demo-later").isDisabled() && await install.isDisabled(), "nothing is ticked by itself, and each can be but the one that does not fit");
      check(await row("demo-tiles").locator("img").first().evaluate(async (image) => { await image.decode(); return image.naturalWidth === 480; }) && asked().filter((entry) => entry.includes("inflight")).length === 0, "each has one picture there; the others are not loaded yet");
      check(await dialogs.evaluate((dialog) => { const body = dialog.querySelector(".theme-body"); return dialog.offsetHeight < 450 && body.scrollHeight === body.clientHeight; }), "the dialog is no higher than what is in it");
      await escape(); check(await focused() === "add", "Escape closes the dialog and leads back to its button");

      // The details.
      const demo = index.themes.find((one) => one.id === "demo-tiles");
      await details("demo-tiles");
      await page.waitForFunction(() => [...document.querySelectorAll("dialog .theme-pictures img")].filter((image) => image.naturalWidth).length === 3);
      check(same(await facts(), { Publisher: "Example Rotorflight", Version: "1.1.0", "Tested with": "0.3.0 (snapshot)", Screens: "800x480, 480x320, 480x272", Size: Math.ceil(demo.size / 1024) + " KB" }) &&
        same(await dialogs.locator("figcaption").allTextContents(), ["before the flight", "in flight", "after the flight"]) && same(await tags(), []) && same(await actions(), ["Select"]), "a press on it opens the details: three pictures, the facts and the button");
      check(same(await dialogs.locator(".theme-body > p").allTextContents(), [demo.description, demo.about]) && same(await news(), [EN["themes.new"], "1.1.0 1.0.10 1.0.9"]) && (await pairs(".theme-news"))["1.1.0"] === demo.changes[0].text && await dialogs.locator("dd i, p b").count() === 0,
        "with what to expect and the last changes, as they stand and never as a part of the page");
      await back();
      check(await focused() === "open-demo-tiles" && await page.locator("dialog").count() === 1, "Escape closes them and leads back to the row among the further ones"); await escape();
      await details("demo-gauge");
      check(await dialogs.locator(".theme-body > p").count() === 1 && same(await news(), [EN["themes.new"], "0.9.2"]) && same(await tags(), ["Partly English"]), "each of the two stands there where the theme has it"); await escape();
      await details("demo-later"); check(same(await news(), []) && same(await tags(), ["Not compatible: needs a newer RFSuite than 0.3.0 (snapshot)"]) && same(await actions(), []), "and nothing where it has none; one for a newer suite says so and has no button to choose it");
      await dialogs.getByRole("button", { name: "Close" }).click(); await page.waitForFunction(() => !document.querySelector("dialog .theme-facts")); await dialogs.getByRole("button", { name: "Close" }).click(); await page.waitForFunction(() => !document.querySelector("dialog"));
      await details("demo-tiles"); await dialogs.getByRole("button", { name: "Select", exact: true }).click(); await page.waitForFunction(() => !document.querySelector("dialog .theme-facts"));
      check(await page.locator("dialog").count() === 1 && await tick("demo-tiles").isChecked() && await focused() === "open-demo-tiles", "chosen in the details it leads back to the further ones, where it is ticked"); await escape();
      check(same(await ticked(), ["demo-tiles"]) && await dialogs.count() === 0 && await install.isEnabled(), "chosen in the details it is ticked, and a theme alone can be installed");
      check(same(await rows(), ["demo-tiles: 1.1.0 | Example Rotorflight; Will be installed"]) && same(await lines(), []), "what is chosen stands below the suite and says that it will be installed");
      await add(); check(await tick("demo-tiles").isChecked(), "and is still ticked among the further ones"); await escape();
      await press("demo-tiles", "Do not select"); check(same(await ticked(), []) && await install.isDisabled(), "and the other way round");
      await add(); await tick("demo-tiles").focus(); await page.keyboard.press("Space"); check(await focused() === "tick-demo-tiles" && await tick("demo-tiles").isChecked(), "a tick among the further ones keeps the focus"); await escape();
      check(await focused() === "add", "and behind a tick the dialog leads back to its button too, which was drawn anew");
      await tick("demo-tiles").click(); // not uncheck(), which looks for the row again
      check(same(await rows(), []) && await focused() === "add" && await install.isDisabled(), "its tick below the suite takes it away again, and the focus goes to the button");
      // What was chosen stays in sight when it cannot be had any more, and is not installed then.
      await pick("demo-tiles"); const wordless = index.themes.map((theme) => theme.id === "demo-tiles" ? { ...theme, suites: {} } : theme);
      await publish({ ...index, generatedAt: now(), themes: wordless }); await loads();
      check(same(await ticked(), []) && (await rows())[0].endsWith("Not compatible: texts missing in RFSuite 0.3.0 (snapshot)") && await panel.locator("input:enabled").count() === 0 && await install.isDisabled(), "chosen, but not to be had any more: in sight, and not installed");
      await publish({ ...index, generatedAt: now() }); await loads(); check(same(await ticked(), ["demo-tiles"]), "and there again with the next list"); await page.reload(); await ready(); await listed(); await chooseCard();

      // Made for a newer suite: in sight, and not to be had, whatever is published. Made for an older one: installed behind a warning in the same question.
      await publish({ ...index, generatedAt: now(), suites: [{ tag: "snapshot/2.0.0", contract: 2 }, ...index.suites] }); await loads();
      check((await further()).includes("demo-later: 2.0.0 | Example; Not compatible: needs a newer RFSuite than 0.3.0 (snapshot)"), "one that needs more than the suite has says so: " + await further());
      await add(); check(await tick("demo-later").isDisabled() && await tick("demo-tiles").isEnabled(), "and its tick is off"); await escape(); answer = false;
      await publish({ ...index, generatedAt: now(), suites: index.suites.map((one) => one.tag === "snapshot/0.3.0" ? { ...one, contract: 3, contractFrom: 2 } : one) }); await loads();
      await pick("demo-tiles"); await go(); check(questions[0].startsWith("Theme Demo Tiles: Made for an older RFSuite: does not work with 0.3.0 (snapshot).\n\nInstall theme Demo Tiles 1.1.0 on "), "so does one the suite no longer serves: " + questions[0]);
      answer = true; await tick("demo-tiles").click(); await publish({ ...index, generatedAt: now() }); await loads();

      // Long texts, many themes, on a phone and on a tablet, in every language: nothing is cut off.
      const longest = { ...index.themes[0], id: "demo-longest", name: "W".repeat(24), version: "123456.123456.123456", description: "W".repeat(20) + " w".repeat(50), maintainers: ["A-Name-As-Long-As-They-Can-Be-On-GitHub1", "Another-Example"], maintained: true,
        about: "W".repeat(60) + " w".repeat(270), changes: [{ version: "123456.123456.123456", text: "W".repeat(40) + " w".repeat(80) }] };
      await cp(path.join(themed, "themes", index.commit, index.themes[0].id), path.join(themed, "themes", index.commit, longest.id), { recursive: true });
      const record = (id, name, version) => JSON.stringify({ format: 1, state: "installed", id, name, version, commit: index.commit, suite: "snapshot/0.3.0", language: "de", files: [{ path: "init.lua", size: 1, sha256: "a".repeat(64) }] });
      await seed(page, { [mine + "demo-longest/installed.json"]: record("demo-longest", longest.name, "123456.123456.123455"), [mine + "demo-longest/init.lua"]: "x" });
      await publish({ ...index, generatedAt: now(), themes: [...index.themes, longest] }); await loads(); await chooseCard();
      await pick("demo-gauge"); await panel.locator('[data-theme="demo-gauge"]').waitFor();
      check(same(await ticked(), ["demo-longest", "demo-gauge"]) && (await rows())[0].endsWith("; Update; Remove") && !(await further()).some((one) => one.startsWith("demo-longest")), "an update is ticked, as with a package, and what is installed has its Remove in the row, above what was chosen, and is no further one");
      await page.setViewportSize({ width: 390, height: 700 });
      for (const [code, texts] of Object.entries(languages)) {
        await speak(page, code); await ready(); const cut = await cutOff(page, 390);
        await add(); cut.push(...await cutOff(page, 390)); await escape();
        for (const id of ["demo-longest", "demo-later", "demo-gauge"]) {
          await details(id); cut.push(...await cutOff(page, 390));
          check(same(Object.keys(await facts()), ["publisher", "version", "tested", "screens", "size"].map((key) => texts["themes." + key])), code + ": the facts of " + id);
          const whole = await dialogs.evaluate((dialog) => { const at = dialog.getBoundingClientRect(); return at.width === innerWidth && at.height === innerHeight; });
          check(whole && await dialogs.getByRole("button", { name: texts["themes.close"] }).isVisible(), code + ": on a phone they fill the window"); await escape();
        }
        check(cut.length === 0, code + ": nothing of it is cut off on a phone" + (cut.length ? ": " + cut.join("; ") : ""));
      }
      await page.setViewportSize({ width: 1280, height: 720 }); await speak(page, "en"); await ready();
      await fitsTablet(page, "with the themes", ["#themes", '.theme-row[data-theme="demo-longest"]']);
      await fitsTablet(page, "with the details of a theme", ["dialog .theme-pictures"], { prepare: async () => { await escape(); await ready(); await details("demo-longest"); } });
      await fitsTablet(page, "with the further themes", ["dialog .theme-list"], { prepare: async () => { await escape(); await ready(); await add(); } });
      await escape(); await ready(); await tick("demo-gauge").click();
      await tick("demo-longest").uncheck(); check(same(await ticked(), []) && (await rows()).length === 1 && !(await further()).some((one) => one.startsWith("demo-longest")), "an update that is taken away does not come back among the further ones");
      answer = true; await row("demo-longest").getByRole("button", { name: "Remove: " + longest.name }).click(); await ready(); // changed files are asked about
      check(questions.at(-1).includes("Remove the theme " + longest.name) && await read(page, mine + "demo-longest/installed.json") === null, "a theme is removed from its row");
      check(await focused() === "add", "and the focus stays among the themes");
      await publish({ ...index, generatedAt: now() }); await loads();

      // Several in one go.
      await pick("demo-tiles", "demo-gauge"); answer = false; await go();
      check(questions.length === 1 && questions[0].startsWith("Install theme Demo Gauge 0.9.2, theme Demo Tiles 1.1.0 on ") && await read(page, mine + "demo-tiles/init.lua") === null && same(await ticked(), ["demo-gauge", "demo-tiles"]), "it asks once about both, and a no changes nothing");
      answer = true;
      check((await go()).startsWith("Themes installed: Demo Gauge 0.9.2, Demo Tiles 1.1.0. Choose one on the radio") && same(await ticked(), []) && same((await rows()).filter((one) => one.endsWith("; Up to date; Remove")).map((one) => one.split(":")[0]), ["demo-gauge", "demo-tiles"]),
        "both are installed, and there is nothing left to tick");
      check((await read(page, mine + "demo-tiles/preflight.lua")).includes('title = "EMPFANG AUSSEN"') && JSON.parse(await read(page, mine + "demo-tiles/installed.json")).state === "installed", "with their texts in the suite's language");
      check(await tick("demo-tiles").isHidden(), "one that is up to date has no tick");

      // One that fails does not stop the others.
      const raised = (version, ...ids) => publish({ ...index, generatedAt: now(), themes: index.themes.map((theme) => ids.includes(theme.id) ? { ...theme, version, changes: [{ version, text: "New." }, { version: "2.0.0", text: "Also new." }, ...theme.changes ?? []] } : theme) });
      await raised("3.0.0", "demo-gauge", "demo-tiles"); await seed(page, { [mine + "demo-tiles/extra.lua"]: "added by hand" }); await loads(); await chooseCard();
      check(same(await ticked(), ["demo-gauge", "demo-tiles"]) && (await rows())[1].startsWith("demo-tiles: 1.1.0 → 3.0.0 |"), "two updates are ticked");
      await details("demo-tiles"); check(same(await news(), [EN["themes.newSince"].replace("{version}", "1.1.0"), "3.0.0 2.0.0"]), "the details say what is new since the version on the card, and nothing older"); await escape();
      await page.evaluate(() => {
        window.openFile = FileSystemDirectoryHandle.prototype.getFileHandle; window.themeFolder = "";
        const folder = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
        FileSystemDirectoryHandle.prototype.getDirectoryHandle = async function (name, options) { const found = await folder.call(this, name, options); found.called = name; return found; };
        FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) { return this.called === "demo-gauge" && name.startsWith("inflight.lua") && options?.create ? Promise.reject(new Error("no room for it")) : window.openFile.call(this, name, options); };
      });
      const failed = await go();
      check(questions[0].startsWith("Files of the theme Demo Tiles on the card were changed, added or deleted by hand. These changes will be lost.\n\nInstall theme Demo Gauge 3.0.0, theme Demo Tiles 3.0.0"), "what would be lost is said in the same question");
      check(failed.startsWith("The theme Demo Gauge was not installed: no room for it") && failed.includes("Themes installed: Demo Tiles 3.0.0.") && await page.locator("#result").evaluate((element) => element.classList.contains("error")) &&
        (await rows())[0].includes("Not finished: install it again") && (await rows())[1].endsWith("Up to date; Remove") && await read(page, mine + "demo-tiles/extra.lua") === null, "the other is installed, and the one that failed is named with a sentence");
      await page.evaluate(() => { FileSystemDirectoryHandle.prototype.getFileHandle = window.openFile; });
      await tick("demo-gauge").check(); await go(); check((await rows())[0].endsWith("Up to date; Remove"), "installed again it is finished");

      // Cancel holds before the next theme is written.
      await raised("4.0.0", "demo-gauge", "demo-tiles"); await loads(); await page.route("**/demo-tiles/radio/**", async (route) => { await page.locator("#cancel-action").click(); await route.continue(); }, { times: 1 });
      const cancelled = await go();
      check(cancelled === "Cancelled. Not installed: Demo Tiles 4.0.0.\n\nThemes installed: Demo Gauge 4.0.0. Choose one on the radio in RFSuite: System > Settings > Dashboard > Theme." && (await rows())[0].startsWith("demo-gauge: 4.0.0 |") && (await rows())[1].startsWith("demo-tiles: 3.0.0 → 4.0.0"), "a Cancel leaves the first installed and the second as it was: " + cancelled + " | " + await rows());

      // A Cancel behind a failure does not hide it, and one that cannot be read does not stop the other.
      await raised("4.1.0", "demo-gauge", "demo-tiles"); await loads();
      await page.evaluate(() => {
        FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) { if (this.called !== "demo-gauge" || !name.startsWith("inflight.lua") || !options?.create) return window.openFile.call(this, name, options); document.querySelector("#cancel-action").click(); return Promise.reject(new Error("no room for it")); };
      });
      const hidden = await go();
      check(hidden === "The theme Demo Gauge was not installed: no room for it\n\nCancelled. Not installed: Demo Tiles 4.1.0." && (await rows())[0].includes("Not finished: install it again"), "a Cancel behind a failure does not hide it: " + hidden);
      await page.evaluate(() => {
        FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) { return this.called === "demo-tiles" && name === "preflight.lua" ? Promise.reject(new DOMException("bad sector", "NotReadableError")) : window.openFile.call(this, name, options); };
      });
      await tick("demo-gauge").check(); const unread = await go();
      check(questions[0].startsWith("Install theme Demo Gauge 4.1.0 on ") && unread.startsWith("The theme Demo Tiles was not installed: bad sector") && unread.includes("Themes installed: Demo Gauge 4.1.0."), "one that cannot be read does not stop the other: " + questions[0] + " | " + unread);
      await page.evaluate(() => { FileSystemDirectoryHandle.prototype.getFileHandle = window.openFile; });

      // The card is gone behind the first failure: what came of the themes is said all the same.
      await raised("4.2.0", "demo-gauge", "demo-tiles"); await loads(); await chooseCard();
      await page.evaluate(() => {
        FileSystemDirectoryHandle.prototype.getFileHandle = function (name, options) { if (this.called !== "demo-gauge" || !name.startsWith("inflight.lua") || !options?.create) return window.openFile.call(this, name, options); window.badFolder = "SCRIPTS"; return Promise.reject(new Error("no room for it")); };
      });
      const gone = await go();
      check(gone.startsWith("The theme Demo Gauge was not installed: no room for it\n\nThe theme Demo Tiles was not installed: ") && await page.locator("#notice").isVisible(), "a card that is gone does not hide what came of the themes: " + gone);
      check(await page.locator("#card-name").textContent() === EN["card.none"] && await install.isDisabled() && await page.locator("#install-reason").textContent() === EN["reason.noCard"] && await page.locator("#resume").isDisabled() &&
        same(await lines(), [EN["themes.noCard"]]) && await panel.locator("input:enabled, .theme-row > button.secondary:enabled").count() === 0, "and nothing is offered for it until it is chosen again");
      await page.evaluate(() => { window.badFolder = ""; FileSystemDirectoryHandle.prototype.getFileHandle = window.openFile; }); await chooseCard();

      // With the suite, in one go, for the suite that is ticked.
      await seed(page, { "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1\n" }); await chooseCard(); await test.check(); await ready();
      const meant = await page.locator('[data-package="edgetx-suite"] select[data-field="version"]').inputValue(); await test.uncheck(); // the version the page offers this card
      const suite = catalog.releases.find((release) => release.packageId === "edgetx-suite" && release.tag === meant && release.language === "en"), number = suite.version.split(".");
      // The contract is the package's own, as in the published list: the suite it is installed with names it on the card. One without is taken as 1.
      const named = (await preparePackage(suite, await readFile(new URL("../dist/" + suite.file, import.meta.url)))).files.find(({ path }) => path.endsWith("/widgets/dashboard/theme_api.lua"));
      const contract = named ? Number(/^local CONTRACT = (\d+)/m.exec(new TextDecoder().decode(named.bytes))[1]) : 1;
      const known = { ...index, generatedAt: now(), suites: [{ tag: suite.tag, contract }, ...index.suites.filter((one) => one.tag !== suite.tag)], themes: index.themes.map((theme) => ({ ...theme, version: theme.id === "demo-tiles" ? "5.0.0" : theme.version, contract: theme.id === "demo-later" ? contract + 1 : theme.contract, suites: { ...theme.suites, ...(theme.suites["snapshot/0.3.0"] ? { [suite.tag]: theme.suites["snapshot/0.3.0"] } : {}) } })) };
      await publish(known); await loads();
      check(same(await lines(), [EN["themes.oldSuite"].replace("{version}", "0.2.1")]) && ![...await rows(), ...await further()].some((one) => one.includes("Not compatible")), "a suite that can show none of them is named once, not at each");
      await add(); check(await dialogs.locator("input").count() === 1 && await dialogs.locator("input:enabled").count() === 0 && await dialogs.locator("p.muted").textContent() === EN["themes.oldSuite"].replace("{version}", "0.2.1"), "and among the further ones none can be ticked, with the reason above them"); await escape();
      await test.check(); await ready(); const box = page.locator('[data-package="edgetx-suite"] .package-head input');
      await box.check(); check(same(await lines(), []) && await tick("demo-tiles").isEnabled() && (await further())[0].includes("Not compatible: needs a newer RFSuite than"), "with the newer suite ticked they are held against that one");
      await box.uncheck(); check(same(await lines(), [EN["themes.oldSuite"].replace("{version}", "0.2.1")]), "and without the tick against the one on the card"); await box.check();
      await page.locator('[data-package="edgetx-suite"] select[data-field="language"]').selectOption("en"); // the one language each catalogue has
      check(same(await ticked(), ["demo-tiles"]), "the update is ticked for it");
      // A package that fails or is cancelled ends the action: the themes behind it are named.
      await page.evaluate(() => { window.zipFetch = window.fetch; window.fetch = (...args) => { const done = window.zipFetch(...args); if (String(args[0]).endsWith(".zip")) document.querySelector("#cancel-action").click(); return done; }; });
      const cut = await go(); await page.evaluate(() => { window.fetch = window.zipFetch; });
      check(cut === "Cancelled. Nothing was written to the card.\n\nThemes not installed: Demo Tiles 5.0.0." && same(await ticked(), ["demo-tiles"]), "a Cancel during a package names the themes behind it: " + cut);
      const both = await go();
      check(questions[0].startsWith("Install RFSuite for EdgeTX " + suite.version + ", theme Demo Tiles 5.0.0 on ") && both.startsWith("Installed 1 package(s)") && both.includes("Themes installed: Demo Tiles 5.0.0."), "suite and theme are installed in one go: " + both);
      check((await read(page, "SCRIPTS/RFSUITE/core/lib/version.lua")).includes(number[1]) && JSON.parse(await read(page, mine + "demo-tiles/installed.json")).suite === suite.tag, "the theme for the suite that came with it");
      await test.uncheck();

      // An RFSuite that is no published one and names no contract, or cannot be read whole: what is there can be removed, and nothing is offered.
      const build = "SCRIPTS/RFSUITE/core/build.txt", stamp = await read(page, build), api = "SCRIPTS/RFSUITE/core/widgets/dashboard/theme_api.lua", names = named ? await read(page, api) : "return {}";
      await publish({ ...known, themes: known.themes.map((theme) => ({ ...theme, version: "6.0.0" })) }); await loads();
      await seed(page, { [build]: "0123456789abcdef-" + suite.version + "-master-0123456789ab", [api]: "return {}" }); await chooseCard();
      check((await lines())[0].startsWith("There are no themes for RFSuite " + suite.version + "-master-0123456789ab") && same(await ticked(), []) && (await rows())[1].endsWith("; Installed; Remove"), "beside an RFSuite built from source a theme is installed, not up to date");
      await seed(page, { [build]: stamp, [api]: names });
      await page.evaluate(() => {
        window.readFile = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = function () { return this.name === "system_locale.lua" ? Promise.reject(new DOMException("bad sector", "NotReadableError")) : window.readFile.call(this); };
      });
      await chooseCard(); check(same(await lines(), [EN["themes.uncertainSuite"]]) && same(await ticked(), []), "nor is anything offered that the writer would refuse");
      await details("demo-tiles"); check((await dialogs.locator("p.muted").textContent()) === EN["themes.uncertainSuite"] && same(await actions(), ["Remove"]), "and the details say why"); await escape();
      await page.evaluate(() => { FileSystemFileHandle.prototype.getFile = window.readFile; });

      // The pilot's own folder under the name of one in the list.
      await seed(page, { [mine + "demo-later/init.lua"]: "the pilot's own" }); await chooseCard();
      const theirOwn = await further(); check(theirOwn.length === 1 && theirOwn[0].includes("Your own theme in the folder demo-later: the updater removes only themes it has installed") && !theirOwn[0].endsWith("Remove") && !(await rows()).some((one) => one.startsWith("demo-later")), "a folder the updater did not install says why it cannot be removed here");

      // No longer in the list; and the removal.
      await publish({ ...known, themes: known.themes.filter((theme) => theme.id !== "demo-tiles") }); await loads();
      check((await rows()).at(-1) === "demo-tiles: 5.0.0; No longer offered; Remove", "a theme that is no longer offered stays, with its Remove");
      await details("demo-tiles"); check(same(await facts(), { Version: "5.0.0" }) && same(await actions(), ["Remove"]) && await dialogs.locator("img").count() === 0, "its details have what the card says"); await escape();
      await page.evaluate(() => { // Cancel while the folder is read for the question
        const read = FileSystemFileHandle.prototype.getFile;
        FileSystemFileHandle.prototype.getFile = async function () { if (this.name === "installed.json") { FileSystemFileHandle.prototype.getFile = read; document.querySelector("#cancel-action").click(); } return read.call(this); };
      });
      questions.length = 0; await press("demo-tiles", "Remove");
      check(questions.length === 0 && await page.locator("#progress-label").textContent() === EN["status.stopped"] && await read(page, mine + "demo-tiles/installed.json") !== null, "a removal can be cancelled before it is asked about");
      await escape(); const theirs = record("demo-tiles", "Demo Tiles", "9.9.9"); await chooseCard(); await seed(page, { [mine + "demo-tiles/installed.json"]: theirs }); questions.length = 0;
      await row("demo-tiles").getByRole("button", { name: "Remove: Demo Tiles" }).click(); await ready();
      check(questions.length === 0 && (await page.locator("#result").textContent()).includes("folder has changed") && await read(page, mine + "demo-tiles/installed.json") === theirs && (await rows()).at(-1).startsWith("demo-tiles: 9.9.9"), "an installation the pilot has not seen is not removed, and is shown");
      await row("demo-tiles").getByRole("button", { name: "Remove: Demo Tiles" }).click(); await waitOperation(page);
      check(await page.locator("#progress-label").textContent() === EN["themes.done"] && await page.locator("#result").textContent() === "Theme Demo Tiles removed." && await read(page, mine + "demo-tiles/installed.json") === null && await read(page, mine + "mine/init.lua") === "the pilot's own theme", "a theme is removed, the pilot's own stay");

      // A list that does not come, or is none: one line, and the packages do not wait for it.
      const quiet = async (name) => {
        await listed(); const said = await lines();
        check(said.length === 1 && said[0].startsWith(EN["themes.failed"].split("{")[0]) && same((await rows()).map((one) => one.split(":")[0]), ["demo-gauge"]) && await page.locator("#notice").isHidden() && await page.locator("#activity-log").evaluate((log) => !log.open), name + ": one line, with what is on the card and can be removed: " + said);
      };
      await page.locator("#activity-log").evaluate((log) => { log.open = false; }); // an error above has opened it
      await writeFile(path.join(themed, "themes.json"), "<html>"); await loads(); await quiet("a broken list");
      await rm(path.join(themed, "themes.json")); await loads(); await quiet("no list");
      let release; const held = new Promise((resolve) => { release = resolve; });
      await page.route("**/themes.json", async (route) => { await held; await route.abort(); });
      await page.reload(); await ready(); await test.check();
      check(await panel.locator("p").textContent() === EN["themes.loading"], "while the list is asked for"); await chooseCard();
      const scripts = page.locator('[data-package="lua-scripts"] .package-head input'); await page.locator('[data-package="edgetx-suite"] .package-head input').uncheck(); await scripts.check();
      check((await go()).startsWith("Installed 1 package(s)") && await panel.locator("p").first().textContent() === EN["themes.loading"], "a package is installed meanwhile"); release();
      await quiet("an address that cannot be reached"); await page.unroute("**/themes.json");
      await page.evaluate(() => { window.badFolder = "dashboard"; }); await publish({ ...known, themes: [], generatedAt: "2026-01-02T12:00:00Z" }); await loads();
      check((await lines()).some((line) => line === EN["themes.empty"]) && (await lines())[0].includes("Newer themes may be missing"), "an empty list says so, and an old one its date");
      await publish(known); await loads(); await chooseCard(); check((await lines())[0].startsWith(EN["themes.cardUnreadable"].split("{")[0]) && await panel.locator("input:enabled").count() === 0, "themes on the card that cannot be read are said in one line too");
      await add(); check(await dialogs.locator("input:enabled").count() === 0, "and none can be ticked then"); await escape();
      check(errors.length === 0, "the themes: no uncaught errors" + errors.join("; "));
      await context.close();

      // Those of RFSuite for Ethos, below that suite and from a list of its own. As long as nobody can have one, the tab says nothing of them.
      {
        const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block" });
        await context.addInitScript(() => { Object.defineProperty(window, "showDirectoryPicker", { configurable: true, value: async () => navigator.storage.getDirectory() }); });
        await context.route("https://api.github.com/**", (route) => route.fulfill({ status: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: "{}" }));
        const page = await context.newPage(), errors = [], questions = [], own = "scripts/rfsuite.user/dashboard/", now = () => new Date().toISOString().replace(/\.\d+/, "");
        page.on("pageerror", (error) => errors.push(error.message)); page.on("dialog", async (dialog) => { questions.push(dialog.message()); await dialog.accept(); });
        const ready = () => page.waitForFunction(() => !document.querySelector("#choose-card").disabled), panel = page.locator("#themes"), activity = () => page.locator("#activity-text").textContent();
        const publishEthos = (value) => writeFile(path.join(themed, "themes-ethos.json"), JSON.stringify({ ...index, generatedAt: now(), ...value }));
        // The panel is on the page also while it is hidden, and says when its list has been dealt with.
        const answered = async (work) => { const asks = page.waitForRequest((request) => request.url().endsWith("/themes-ethos.json")); await work(); await asks; await ready(); await page.locator("#tab-ethos").click(); await page.locator('#themes[aria-busy="false"]').waitFor({ state: "attached" }); };
        await rm(path.join(themed, "themes-ethos.json"), { force: true });
        for (const theme of index.themes) await cp(fileURLToPath(new URL("./themes/repository/themes/" + theme.id, import.meta.url)), path.join(themed, "themes-ethos", index.commit, theme.id), { recursive: true });
        await publish({ ...index, generatedAt: now() });
        await answered(() => page.goto("http://127.0.0.1:" + site.address().port + "/"));
        await seed(page, { "sdcard.cpuid": "marker", "radio.bin": "radio", "scripts/other/main.lua": "other app", "scripts/rfsuite.user/settings.ini": "pilot settings", "scripts/rfsuite/main.lua": 'local version = {major = 0, minor = 3, revision = 0, suffix = ""}',
          "scripts/rfsuite/audio/en/beep.wav": "beep", "scripts/rfsuite/audio/de/beep.wav": "piep" });
        const choose = async () => { await page.locator("#choose-card").click(); await waitOperation(page); };
        // The list of the EdgeTX themes, which is there, says one line each time it is asked for; that is all there is of themes in the log.
        let asked = 1; const quiet = async (name) => {
          const line = EN["themes.count"].replace("{count}", index.themes.length);
          await page.waitForFunction(([line, times]) => document.querySelector("#activity-text").textContent.split(line).length > times, [line, asked]);
          check(await panel.isHidden() && !/theme/i.test(await page.locator("#packages").innerText()) &&
          same((await activity()).split("\n").filter((line) => /theme/i.test(line)).map((one) => one.endsWith(line)), Array(asked).fill(true)) && !(await activity()).includes(EN["status.listRetry"].split("{")[0]), "Ethos, " + name + ": nothing is said of themes");
        };
        await quiet("no list and no card");
        await page.route("**/themes-ethos.json", (route) => route.abort()); await answered(() => page.locator("#refresh-catalog").click()); asked++; await quiet("no connection"); await page.unroute("**/themes-ethos.json");
        await page.locator("#tab-edgetx").click(); check(!(await panel.textContent()).includes(EN["themes.experimental"]), "which is not said of those for EdgeTX"); check(await panel.isVisible() && await panel.evaluate((element) => element.previousElementSibling.dataset.package === "edgetx-suite"), "while those of the other tab are there"); await page.locator("#tab-ethos").click();
        await choose(); await quiet("no list");
        for (const [name, value] of [["an empty list", { themes: [] }], ["no release that can show one", { suites: index.suites.map((suite) => ({ ...suite, contract: 0 })) }], ["none that a release can show", { themes: index.themes.filter((theme) => theme.contract > 1) }],
          ["none with all its texts", { themes: index.themes.map((theme) => ({ ...theme, suites: Object.fromEntries(Object.keys(theme.suites).map((tag) => [tag, { missing: ["widgets.x"] }])) })) }]]) {
          await publishEthos(value); await answered(() => page.locator("#refresh-catalog").click()); asked++; await quiet(name);
        }
        await publishEthos({}); await answered(() => page.locator("#refresh-catalog").click()); await panel.locator(".theme-add").waitFor();
        check(await panel.evaluate((element) => element.previousElementSibling.dataset.package === "ethos-suite") && await page.locator("#themes").count() === 1, "with a list they stand right below RFSuite for Ethos");
        check(await panel.locator(".theme-note").textContent() === EN["themes.experimental"], "one word above them says that they are experimental");
        const add = () => panel.locator(".theme-add").click(), dialog = page.locator("dialog"), escape = async () => { await page.keyboard.press("Escape"); await dialog.waitFor({ state: "detached" }); };
        await add(); check(await dialog.locator("img").first().evaluate(async (image) => { await image.decode(); return image.src.includes("/themes-ethos/") && image.naturalWidth > 0; }), "with pictures from their own folder"); await escape();
        const suite = page.locator('[data-package="ethos-suite"] .package-head input'); if (await suite.isChecked()) await suite.uncheck();
        await add(); await dialog.locator('[data-theme="demo-tiles"] input').check(); await escape(); await page.locator("#install-selected").click(); await waitOperation(page);
        const said = await page.locator("#result").textContent(), record = JSON.parse(await read(page, own + "demo-tiles/installed.json"));
        check(questions.at(-1).startsWith("Install theme Demo Tiles 1.1.0 (demo-tiles) on ") && said.startsWith("Themes installed: Demo Tiles 1.1.0 (demo-tiles). Choose one on the radio in RFSuite: System > Settings > Dashboard > Themes."), "a theme alone is installed, and named with its folder: " + said);
        check(record.language === "de" && record.state === "installed" && (await read(page, own + "demo-tiles/preflight.lua")).includes("SPANNUNG") && await read(page, "scripts/rfsuite.user/settings.ini") === "pilot settings", "in the language of the suite, beside the pilot's settings");
        await page.locator("#tab-edgetx").click(); check(await page.locator("#themes").count() === 0, "none on the other tab, whose packages are not for this card");
        await page.locator("#tab-ethos").click();
        await panel.locator('[data-theme="demo-tiles"]').getByRole("button", { name: EN["themes.remove"] }).click(); await waitOperation(page);
        check(await read(page, own + "demo-tiles/init.lua") === null && await read(page, "scripts/rfsuite.user/settings.ini") === "pilot settings", "and is removed again");
        // A theme only the suite's main branch can show is offered on a development build, and to nobody else.
        const [tiles] = index.themes.filter((theme) => theme.id === "demo-tiles"), main = { ...tiles, contract: 2, tested: [], suites: { master: tiles.suites["snapshot/0.3.0"] } };
        await publishEthos({ themes: [main], suites: index.suites.map((suite) => ({ ...suite, contract: 0 })) }); await answered(() => page.locator("#refresh-catalog").click());
        if (await suite.isChecked()) await suite.uncheck();
        check(await panel.isHidden(), "a theme for the main branch alone: nothing is said on a published suite");
        await seed(page, { "scripts/rfsuite/main.lua": 'local version = {major = 0, minor = 3, revision = 1, suffix = "0.3.1-master-0123456789ab"}', "scripts/rfsuite/widgets/dashboard/theme_contract.lua": "local CONTRACT = 2\n" });
        await choose(); if (await suite.isChecked()) await suite.uncheck(); await panel.locator(".theme-add").waitFor();
        check(await panel.locator(".theme-note").textContent() === EN["themes.experimental"] && !(await panel.textContent()).includes("0.3.1"), "on a development build it is offered, under that word alone");
        await add(); await dialog.locator('[data-theme="demo-tiles"] input').check(); await escape(); await page.locator("#install-selected").click(); await waitOperation(page);
        const built = JSON.parse(await read(page, own + "demo-tiles/installed.json"));
        check(built.state === "installed" && built.suite === "0.3.1-master-0123456789ab" && built.language === "de", "and installed for it: " + JSON.stringify([built.state, built.suite, built.language]));
        check(errors.length === 0, "the themes on Ethos: no uncaught errors" + errors.join("; "));
        await context.close();
      }
    } finally { await new Promise((resolve) => site.close(resolve)); }
  } finally { await rm(themed, { recursive: true, force: true }); }
  console.log(channel + ": " + checks + " UI checks passed (OPFS only).");
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
