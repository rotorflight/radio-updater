import type { Catalog, PackageId, Progress, Release } from "./model.js";
import { validateRelease } from "./catalog.js";
import { arrayBuffer, isHash, sha256 } from "./hash.js";
import { canSwitchEthos, switchEthosToStorage } from "./hid.js";
import { policies, policyFor } from "./policies.js";
import { type CardSession, type CatalogueSource, UpdaterService } from "./service.js";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => el<HTMLButtonElement>(id);
const input = (id: string) => el<HTMLInputElement>(id);
const select = (id: string) => el<HTMLSelectElement>(id);
const service = new UpdaterService();
const base = new URL("./", location.href);
let catalogue: Catalog | null = null;
let catalogueSource: CatalogueSource = "hosted";
let session: CardSession | null = null;
let busy = false;
const choices = new Map<PackageId, { release: Release; checked: boolean }>();
const channelOrder = { release: 0, candidate: 1, snapshot: 2, local: 3 };
const activityLines: string[] = [];
let lastPhase = "";
function logActivity(message: string) {
  activityLines.push("[" + new Date().toLocaleTimeString() + "] " + message);
  if (activityLines.length > 200) activityLines.shift();
  const log = el("activity-text"); log.textContent = activityLines.join("\n"); log.scrollTop = log.scrollHeight;
  button("save-log").disabled = false;
}

function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function notice(message: string, error = false) {
  const box = el("notice"); box.hidden = !message; box.textContent = message;
  box.classList.toggle("error", error);
}
function result(message: string, error = false) {
  const box = el("result"); box.hidden = !message; box.textContent = message;
  box.classList.toggle("error", error);
  if (message) logActivity(message);
}
function progress(event: Progress) {
  if (lastPhase !== event.phase || event.done === 0) { logActivity(event.phase); lastPhase = event.phase; }
  const bar = el<HTMLProgressElement>("progress");
  bar.hidden = false; bar.max = Math.max(1, event.total); bar.value = event.total ? event.done : 0;
  el("progress-label").textContent = event.phase + (event.total && event.phase !== "Checking allocation" ? " | " + event.done + " / " + event.total : "");
  el("progress-file").textContent = event.detail ?? "";
}
function finishProgress(message: string) {
  const bar = el<HTMLProgressElement>("progress"); bar.hidden = false; bar.max = 1; bar.value = 1;
  el("progress-label").textContent = message; el("progress-file").textContent = "";
}
const fileSize = (size: number) => (size / (1024 * 1024)).toFixed(1) + " MiB";

function sortedReleases(id: PackageId): Release[] {
  return (catalogue?.releases ?? []).filter((release) => release.packageId === id)
    .sort((a, b) => channelOrder[a.channel] - channelOrder[b.channel] ||
      Date.parse(b.published ?? "1970-01-01") - Date.parse(a.published ?? "1970-01-01") ||
      b.version.localeCompare(a.version, undefined, { numeric: true }));
}

function compatible(id: PackageId) { return session?.card.system === policyFor(id).system && !session.pending; }

function showCard() {
  const dot = el("card-dot");
  dot.classList.toggle("ready", !!session && session.card.system !== "unknown");
  dot.classList.toggle("warning", session?.card.system === "unknown");
  el("card-name").textContent = session ? session.label + " | " + session.card.system : "No card selected";
  el("card-hint").textContent = session ? session.card.system === "unknown" ?
    "This folder does not look like the root of a supported radio card. Choose the correct root." :
    "Card recognised. Select the packages to update." :
    "Connect your radio in USB storage mode or insert its SD card. Select the root folder when prompted.";
  const details = el("card-details"); details.replaceChildren(); details.hidden = !session || session.card.system === "unknown";
  const add = (name: string, value: string) => {
    const term = document.createElement("dt"), description = document.createElement("dd");
    term.textContent = name; description.textContent = value; details.append(term, description);
  };
  if (session?.card.board) add("Radio", session.card.board);
  if (session?.card.firmware) add("Firmware", session.card.firmware);
  for (const installed of session?.card.packages ?? []) add(policyFor(installed.id).name, (installed.version ?? "Version unknown") + (installed.language ? " | " + installed.language : ""));
  if (session?.card.leftovers.length) add("Previous code", session.card.leftovers.join(", "));
  const pending = session?.pending;
  el("recovery").hidden = !pending;
  if (pending) {
    el("recovery-detail").textContent = policyFor(pending.release.packageId).name + " " + pending.release.version + " | " + pending.phase +
      (pending.phase === "staging" ? ". Use the original release ZIP to finish staging." : ". Keep the card connected while the updater recovers.");
    button("cancel").hidden = pending.phase !== "staging" && pending.phase !== "ready";
    el("repair-label").hidden = pending.phase === "complete";
  }
  el("compatibility").textContent = !window.isSecureContext ? "Open this page over HTTPS to verify downloads or access the card." : service.supported ? "The browser or desktop app will ask for permission to access the selected card." :
    "Folder access is unavailable in this browser. Download a verified ZIP, or use the desktop app.";
}

function updateAvailability() {
  button("choose-card").disabled = busy || !service.supported;
  button("refresh-catalog").disabled = busy;
  button("switch-ethos").disabled = busy;
  button("install-selected").disabled = busy || catalogueSource === "bundled-metadata" || !!session?.pending ||
    ![...choices].some(([id, choice]) => choice.checked && compatible(id));
  const pending = session?.pending;
  const remoteAvailable = catalogueSource !== "bundled-metadata" && !!pending && pending.release.channel !== "local" &&
    catalogue?.releases.some((release) => release.sha256 === pending.release.sha256 && release.packageId === pending.release.packageId);
  button("resume").disabled = busy || !pending || (pending.phase === "staging" && !remoteAvailable);
  button("cancel").disabled = busy || !pending;
  input("repair-file").disabled = busy || !pending;
  const localCompatible = compatible(select("local-package").value as PackageId);
  button("install-local").disabled = busy || !localCompatible;
  for (const control of el("local-form").querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")) control.disabled = busy;
  for (const row of el("packages").querySelectorAll<HTMLElement>(".package")) {
    const id = row.dataset.package as PackageId;
    for (const control of row.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button")) {
      control.disabled = busy || (control instanceof HTMLInputElement && (!compatible(id) || !choices.has(id))) || (control instanceof HTMLButtonElement && (!window.isSecureContext || catalogueSource === "bundled-metadata"));
    }
  }
}

function option(value: string, text: string) {
  const element = document.createElement("option"); element.value = value; element.textContent = text; return element;
}
function field(name: string, element: HTMLElement) {
  const label = document.createElement("label"); label.textContent = name; label.append(element); return label;
}
function renderPackages() {
  const list = el("packages"); list.replaceChildren();
  const ids = Object.keys(policies) as PackageId[];
  for (const id of ids) {
    if (session && session.card.system !== "unknown" && policyFor(id).system !== session.card.system) {
      choices.delete(id); continue;
    }
    const installed = session?.card.packages.find((p) => p.id === id);
    const available = sortedReleases(id);
    const row = document.createElement("article"); row.className = "package"; row.dataset.package = id;
    const head = document.createElement("div"); head.className = "package-head";
    const name = document.createElement("label"), checkbox = document.createElement("input");
    checkbox.type = "checkbox"; name.append(checkbox, document.createTextNode(policyFor(id).name));
    const status = document.createElement("span"); status.className = "installed";
    status.textContent = installed ? "Installed: " + (installed.version ?? "unknown") : session ? "Not installed" : policyFor(id).system;
    head.append(name, status); row.append(head);
    if (!available.length) {
      choices.delete(id); checkbox.disabled = true;
      const explanation = document.createElement("p"); explanation.className = "muted";
      explanation.textContent = "No published package in the current catalogue. A verified local ZIP can be used.";
      row.append(explanation); list.append(row); continue;
    }
    const previous = choices.get(id);
    const preferred = available.find((release) => release.file === previous?.release.file) ??
      available.find((release) => release.version === installed?.version && release.language === installed?.language) ??
      available.find((release) => release.language === installed?.language) ??
      available.find((release) => release.language === "en" || release.language === "all") ?? available[0];
    let choice = { release: preferred, checked: previous?.checked ?? !!installed };
    choices.set(id, choice);
    checkbox.checked = choice.checked;
    checkbox.addEventListener("change", () => { choice.checked = checkbox.checked; updateAvailability(); });
    const channels = document.createElement("select"), versions = document.createElement("select"), languages = document.createElement("select");
    channels.dataset.field = "channel"; versions.dataset.field = "version"; languages.dataset.field = "language";
    const groups = new Map<string, Release[]>();
    for (const release of available) {
      const entries = groups.get(release.tag) ?? []; entries.push(release); groups.set(release.tag, entries);
    }
    const channelLabels = { release: "Releases", candidate: "Release candidates", snapshot: "Snapshots", local: "Local ZIP" };
    for (const channel of [...new Set(available.map((release) => release.channel))]) channels.append(option(channel, channelLabels[channel]));
    channels.value = preferred.channel;
    const metadata = document.createElement("span"), download = document.createElement("button");
    download.type = "button"; download.textContent = "Download verified ZIP"; download.className = "secondary";
    const changeLanguage = () => {
      choice.release = groups.get(versions.value)!.find((release) => release.language === languages.value)!;
      metadata.textContent = fileSize(choice.release.size) + " | " + choice.release.channel;
    };
    const changeVersion = () => {
      const releases = groups.get(versions.value)!;
      const language = choice.release.language;
      languages.replaceChildren();
      for (const release of releases) languages.append(option(release.language, release.language === "all" ? "All" : release.language));
      languages.value = releases.find((release) => release.language === language)?.language ??
        releases.find((release) => release.language === "en")?.language ?? releases[0].language;
      changeLanguage();
    };
    const changeChannel = () => {
      const currentTag = choice.release.tag;
      versions.replaceChildren();
      for (const [tag, entries] of groups) if (entries[0].channel === channels.value) versions.append(option(tag, entries[0].version));
      if ([...versions.options].some((entry) => entry.value === currentTag)) versions.value = currentTag;
      changeVersion();
    };
    channels.addEventListener("change", changeChannel);
    versions.addEventListener("change", changeVersion); languages.addEventListener("change", changeLanguage);
    changeChannel();
    download.addEventListener("click", () => void runAction(async () => {
      progress({ phase: "Downloading and verifying ZIP", done: 0, total: 1 });
      const { bytes, verifiedBy } = await service.download(choice.release, base);
      const url = URL.createObjectURL(new Blob([arrayBuffer(bytes)], { type: "application/zip" }));
      const anchor = document.createElement("a"); anchor.href = url; anchor.download = choice.release.asset; anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
      finishProgress("Verified ZIP ready.");
      result("SHA-256 " + choice.release.sha256 + (verifiedBy === "github" ? catalogueSource === "github" ? " | matches the official GitHub asset digest." : " | checked against GitHub and catalogue." : " | checked against catalogue; GitHub digest unavailable."));
    }));
    const fields = document.createElement("div"); fields.className = "fields";
    fields.append(field("Build channel", channels), field("Version", versions), field("Language", languages));
    const footer = document.createElement("div"); footer.className = "package-footer"; footer.append(metadata, download);
    row.append(fields, footer); list.append(row);
  }
  updateAvailability();
}

async function refreshCard() {
  if (session) session = await service.inspect();
  showCard(); renderPackages();
}

async function runAction(work: () => Promise<void>) {
  if (busy) return;
  busy = true; updateAvailability(); result("");
  try { await work(); }
  catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") result("Selection cancelled.");
    else {
      result(errorText(error), true);
      el<HTMLProgressElement>("progress").hidden = true;
      el("progress-label").textContent = "Operation stopped.";
      if (session) {
        try { await refreshCard(); } catch (reason) { notice("Card could not be read: " + errorText(reason), true); }
      }
    }
  } finally { busy = false; updateAvailability(); }
}

async function loadCatalogue() {
  try {
    const loaded = await service.loadCatalog(base);
    catalogue = loaded.catalogue;
    catalogueSource = loaded.source;
    const label = { github: "GitHub releases", hosted: "Hosted catalogue", bundled: "Bundled catalogue", "bundled-metadata": "Offline catalogue" }[catalogueSource];
    el("catalog-state").textContent = label + " | " + new Date(catalogue.generatedAt).toLocaleDateString();
    logActivity(label + ": " + catalogue.releases.length + " packages.");
    notice(catalogueSource === "bundled-metadata" ? "GitHub is unavailable. Use a verified local ZIP or refresh when connected." : "");
  } catch (error) {
    el("catalog-state").textContent = catalogue ? "Using loaded catalogue" : "Catalogue unavailable";
    notice("Could not load the catalogue: " + errorText(error) + ". A verified local ZIP can still be installed.", true);
  }
  renderPackages();
}

async function installSelected() {
  const selected = [...choices].filter(([id, choice]) => compatible(id) && choice.checked).map(([, choice]) => choice.release);
  if (!selected.length) throw new Error("Select at least one package.");
  if (!window.confirm("Install " + selected.map((release) => policyFor(release.packageId).name + " " + release.version).join(", ") +
    " on " + session!.label + "? Keep the card connected and close other radio updaters until the update finishes.")) return;
  const verified: string[] = [];
  for (const release of selected) {
    progress({ phase: "Downloading " + release.asset, done: 0, total: 1 });
    const { bytes, verifiedBy } = await service.download(release, base);
    verified.push(release.asset + (verifiedBy === "github" ? catalogueSource === "github" ? " (GitHub asset digest)" : " (GitHub + catalogue)" : " (catalogue)"));
    await service.install(release, bytes, progress);
    const choice = choices.get(release.packageId); if (choice) choice.checked = false;
    await refreshCard();
  }
  finishProgress("Installation complete.");
  result("Installed " + selected.length + " package(s). SHA-256 verified: " + verified.join(", ") + ". Protected pilot data retained. Eject the card through your operating system and restart the radio.");
}

async function installLocal() {
  const file = input("local-file").files?.[0];
  const expected = input("local-sha").value.trim().toLowerCase();
  if (!file || !isHash(expected)) throw new Error("Choose a ZIP and enter its expected 64-character SHA-256.");
  if (file.size > 128 * 1024 * 1024) throw new Error("ZIP exceeds the supported archive size.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (await sha256(bytes) !== expected) throw new Error("The local ZIP does not match the expected SHA-256.");
  const id = select("local-package").value as PackageId;
  const official = catalogue?.releases.find((release) => release.packageId === id && release.sha256 === expected && release.size === file.size);
  const release = official ?? validateRelease({ packageId: id, tag: "local", version: input("local-version").value.trim(),
    language: input("local-language").value.trim().toLowerCase(), channel: "local", asset: file.name, file: "", size: file.size, sha256: expected });
  if (!compatible(id)) throw new Error("Select the correct radio card before installing.");
  if (!window.confirm("Install " + policyFor(id).name + " " + release.version + " on " + session!.label + "? Keep the card connected.")) return;
  await service.install(release, bytes, progress);
  await refreshCard(); finishProgress("Installation complete."); result("Local ZIP verified and installed. Eject the card and restart the radio.");
}

async function resume(file?: File) {
  const tx = session?.pending;
  if (!tx) throw new Error("There is no interrupted installation.");
  let bytes: Uint8Array | undefined;
  if (file) {
    if (file.size !== tx.release.size) throw new Error("Choose the exact original ZIP.");
    bytes = new Uint8Array(await file.arrayBuffer());
  } else if (tx.phase === "staging") {
    const original = catalogue?.releases.find((release) => release.packageId === tx.release.packageId && release.sha256 === tx.release.sha256);
    if (!original) throw new Error("Original ZIP unavailable in the catalogue. Choose the original file.");
    const downloaded = await service.download(original, base); bytes = downloaded.bytes;
  }
  await service.resume(bytes, progress);
  await refreshCard(); finishProgress("Installation recovered."); result("Recovery and verification complete. Eject the card and restart the radio.");
}

for (const policy of Object.values(policies)) select("local-package").append(option(policy.id, policy.name));
input("local-language").value = "en";
select("local-package").addEventListener("change", () => {
  input("local-language").value = select("local-package").value === "lua-scripts" ? "all" : "en";
  updateAvailability();
});
button("choose-card").addEventListener("click", () => void runAction(async () => {
  const chosen = await service.select();
  if (chosen) { session = chosen; choices.clear(); showCard(); renderPackages(); }
}));
button("refresh-catalog").addEventListener("click", () => void runAction(loadCatalogue));
button("install-selected").addEventListener("click", () => void runAction(installSelected));
el<HTMLFormElement>("local-form").addEventListener("submit", (event) => { event.preventDefault(); void runAction(installLocal); });
button("resume").addEventListener("click", () => void runAction(() => resume()));
input("repair-file").addEventListener("change", () => {
  const file = input("repair-file").files?.[0]; if (file) void runAction(() => resume(file));
  input("repair-file").value = "";
});
button("cancel").addEventListener("click", () => void runAction(async () => {
  if (!window.confirm("Discard the staged package? The previous installation remains available.")) return;
  await service.cancel(); await refreshCard(); finishProgress("Preparation cancelled.");
}));
button("switch-ethos").hidden = !canSwitchEthos();
button("switch-ethos").addEventListener("click", () => void runAction(async () => {
  if (await switchEthosToStorage()) result("Storage-mode request sent. Wait for the radio volume to appear, then choose its root.");
}));
button("save-log").addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([activityLines.join("\n") + "\n"], { type: "text/plain" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = "rotorflight-updater-log.txt"; anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
});
showCard(); renderPackages();
void runAction(loadCatalogue);
