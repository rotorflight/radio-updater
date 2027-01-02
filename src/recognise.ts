import type { CardInfo, CardStore, Entry, InstalledPackage } from "./model.js";
import { entryIn, key } from "./paths.js";
import { Cancelled, inOperation, readText } from "./store.js";
import { note } from "./trace.js";

const edgetxFolders = ["IMAGES", "LOGS", "MODELS", "RADIO", "SCREENSHOTS", "SOUNDS", "TEMPLATES", "THEMES", "WIDGETS"];
/** Where an EdgeTX suite keeps its core, newest layout first; each has lib/version.lua. */
export const coreLayouts = ["SCRIPTS/RFSUITE/core", "SCRIPTS/TOOLS/rfsuite-core", "SCRIPTS/TOOLS/rfsuite"];
const pick = (text: string | null, pattern: RegExp): string | null => text?.match(pattern)?.[1] ?? null;
function version(text: string | null, patterns: RegExp[]): string | null {
  const parts = patterns.map((pattern) => pick(text, pattern));
  return parts.every((part) => part !== null) ? parts.join(".") : null;
}

// The version a package names in its own files, read the same way from a card and from a ZIP.
/** RFSuite for EdgeTX: `<layout>/lib/version.lua` (M.MAJOR, M.MINOR, M.PATCH). Two more lines are optional
 * and count only above 0: M.SUITE_PATCH, the fourth number of a release of the suite alone (2.4.0.1), and
 * M.RC, the number of a release candidate (2.4.0-RC1). */
export function suiteVersion(versionLua: string | null): string | null {
  const plain = version(versionLua, [/M\.MAJOR\s*=\s*(\d+)/, /M\.MINOR\s*=\s*(\d+)/, /M\.PATCH\s*=\s*(\d+)/]);
  // The first line of each name counts, as in the suite's packager; "" for a missing line and for 0.
  const above0 = (pattern: RegExp) => pick(versionLua, pattern)?.replace(/^0+/, "") ?? "";
  const fourth = above0(/M\.SUITE_PATCH\s*=\s*(\d+)/), candidate = above0(/M\.RC\s*=\s*(\d+)/);
  return plain && plain + (fourth ? "." + fourth : "") + (candidate ? "-RC" + candidate : "");
}
/** A suite built from source has only its number in lib/version.lua; build.txt ("<16 hex digits>-<version>")
 * names the build behind it, for example 0.3.1-master-0123456789ab. The desktop app up to 0.1.10 wrote only
 * the first three numbers there. Where lib/version.lua names no version, only the name of a build from source
 * counts. A build.txt that names neither that number nor such a build changes nothing. */
function suiteBuildVersion(plain: string | null, build: string | null): string | null {
  const named = pick(build, /^[0-9a-f]{16}-([0-9][0-9A-Za-z.-]{0,80})$/);
  // Only a build from source ends in its commit; a release whose version file cannot be read stays unknown.
  if (plain === null) return named !== null && /-[0-9a-f]{12}$/.test(named) ? named : null;
  const names = (number: string | null) => number !== null && !!named?.startsWith(number + "-");
  return names(plain) || (names(pick(plain, /^(\d+\.\d+\.\d+)/)) && /-[0-9a-f]{12}$/.test(named!)) ? named : plain;
}
/** RFSuite for Ethos: scripts/rfsuite/main.lua (major, minor, revision and an optional suffix).
 * The published releases write the whole version into the suffix (suffix = "2.3.1-20260908"
 * beside revision = 0); a suffix that is a version of its own is the version. 2.1 and the first
 * candidates of 2.2.0 name it as config.Version instead. */
export function ethosVersion(mainLua: string | null): { version: string | null; suffix: string | null } {
  const plain = version(mainLua, [/\bmajor\s*=\s*(\d+)/, /\bminor\s*=\s*(\d+)/, /\brevision\s*=\s*(\d+)/]);
  const suffix = pick(mainLua, /\bsuffix\s*=\s*"([^"]*)"/);
  if (plain && suffix && /^\d+\.\d+/.test(suffix)) return { version: suffix, suffix };
  return { version: plain ? plain + (suffix ? (suffix.startsWith("-") ? suffix : "-" + suffix) : "") : pick(mainLua, /config\.Version\s*=\s*"([^"]+)"/), suffix };
}
/** Rotorflight Lua Scripts: SCRIPTS/RF2/rf2.lua (luaVersion), up to 2.2.0 SCRIPTS/RF2/ui.lua (LUA_VERSION). */
export const scriptsVersion = (rf2Lua: string | null, uiLua: string | null = null) =>
  pick(rf2Lua, /luaVersion\s*=\s*"([^"]+)"/) ?? pick(uiLua, /LUA_VERSION\s*=\s*"([^"]+)"/);
/** Stands for the text of a version file that is there and cannot be read; no pattern finds a version in it. */
const UNREADABLE = "\0";
/** The line that names the version of a suite's theme contract, as tools/theme_index.py reads it from a release. Themes alone
 * depend on it: whatever keeps it from being read, the card is recognised as without it. */
async function contractIn(card: CardView, path: string): Promise<{ contract?: number }> {
  const text = await card.evidence(path).catch((error) => {
    if (error instanceof Cancelled) throw error;
    note(path + " could not be read: " + String(error));
    return null;
  });
  const contract = Number(pick(text, /^local CONTRACT = ([0-9]{1,6})\s*$/m));
  return contract ? { contract } : {};
}
/** What a recognition knows from the folders it listed: the card root always, then SCRIPTS and
 * SCRIPTS/TOOLS (or scripts on Ethos), each a handful of entries. A name in a listed folder is
 * answered from the listing; anything else is looked up on the card, as the kind expected, and
 * only when the answer is not already known. Through Android's storage access a lookup of a folder
 * as a file took up to 100 s, a listing of the card root 14 ms. */
class CardView {
  private readonly listed = new Map<string, Entry[]>();
  constructor(private readonly store: CardStore, private readonly signal?: AbortSignal) {}
  /** Stopped by the pilot: before the next card call, never during one. */
  private go() { if (this.signal?.aborted) throw new Cancelled("Checking the card", false); }

  /** What the listings say a path is; undefined when no listing covers it. */
  known(path: string): Entry["kind"] | null | undefined {
    const parts = path.split("/");
    for (let i = 0; i < parts.length; i++) {
      const listing = this.listed.get(key(parts.slice(0, i).join("/")));
      if (!listing) return undefined;
      const entry = entryIn(listing, parts[i]);
      if (!entry) return null;
      if (i === parts.length - 1) return entry.kind;
      if (entry.kind !== "directory") return null;
    }
    return undefined;
  }
  /** Lists a folder once and keeps it; a folder that is not there lists nothing. */
  async list(path: string): Promise<Entry[]> {
    const kept = this.listed.get(key(path));
    if (kept) return kept;
    // A folder a listing says is not there lists nothing; one no listing covers is listed directly.
    const known = path ? this.known(path) : "directory";
    if (known === null || known === "file") return [];
    this.go();
    const entries = await this.store.list(path);
    this.listed.set(key(path), entries);
    return entries;
  }
  async kind(path: string, expected: Entry["kind"]): Promise<Entry["kind"] | null> {
    const known = this.known(path);
    if (known !== undefined) return known;
    this.go();
    return this.store.kind(path, expected);
  }
  async has(path: string, kind: Entry["kind"]): Promise<boolean> {
    return await this.kind(path, kind) === kind;
  }
  /** A file's text; not read when a listing already says it is not there. */
  async text(path: string): Promise<string | null> {
    if (this.known(path) === null) return null;
    this.go();
    return readText(this.store, path);
  }
  /** A read that only describes a package. If it fails and the card still has the name, it is this file or
   * folder alone: the recognition goes on, and with it the search for an unfinished installation. If the
   * name is not found any more or the lookup fails, the card may be gone, and the error stands. */
  private async describing<T>(path: string, expected: Entry["kind"], read: () => Promise<T>, notThere: T, unreadable: T): Promise<T> {
    try { return await read(); }
    catch (error) {
      if (error instanceof Cancelled) throw error;
      this.go();
      const kind = await this.store.kind(path, expected, true).catch(() => null);
      if (!kind) throw error;
      note(path + " could not be read, the recognition goes on without it: " + String(error));
      return kind === expected ? unreadable : notThere;
    }
  }
  /** A file's text; null when there is no such file, UNREADABLE when there is one that cannot be read. */
  evidence(path: string): Promise<string | null> {
    return this.describing<string | null>(path, "file", () => this.text(path), null, UNREADABLE);
  }
  /** The names in a folder; none when there is no such folder, null when there is one that cannot be listed. */
  names(path: string): Promise<Entry[] | null> {
    return this.describing<Entry[] | null>(path, "directory", () => this.list(path), [], null);
  }
}

export async function recognise(store: CardStore, signal?: AbortSignal): Promise<CardInfo> {
  return inOperation(store, () => recogniseCard(new CardView(store, signal)));
}

/** Which radio's card this is, from the card root's listing and RADIO/radio.yml alone, without the
 * packages: what an installation checks before it writes. */
export async function identify(store: CardStore, signal?: AbortSignal): Promise<CardInfo> {
  return inOperation(store, () => identifyCard(new CardView(store, signal)));
}

async function identifyCard(card: CardView): Promise<CardInfo> {
  // Every question about the card root is answered from this one listing.
  await card.list("");
  const radioYml = await card.text("RADIO/radio.yml");
  let hints = 0;
  for (const folder of edgetxFolders) if (await card.has(folder, "directory")) hints++;
  const scripts = await card.has("SCRIPTS", "directory");
  const markers = new Map<string, boolean>();
  for (const name of ["radio.bin", "radio.cpuid", "sdcard.cpuid", "flash.cpuid", "INFO_UF2.TXT"]) markers.set(name, await card.has(name, "file"));
  const marker = ["radio.bin", "radio.cpuid", "sdcard.cpuid", "flash.cpuid"].some((name) => markers.get(name));
  const ethos = marker && (scripts || (markers.get("radio.bin")! &&
    (await card.has("models", "directory") || await card.has("bitmaps", "directory"))));
  const result: CardInfo = {
    system: radioYml !== null ? "EdgeTX" : ethos ? "Ethos" : scripts && hints >= 3 ? "EdgeTX" : "unknown",
    board: pick(radioYml, /^board:[ \t]*["']?([\w-]+)/m),
    firmware: pick(radioYml, /^semver:[ \t]*["']?([0-9A-Za-z_.+-]+)/m),
    packages: [], leftovers: [],
    storage: markers.get("sdcard.cpuid") ? "sdcard" : markers.get("radio.cpuid") ? "radio" : markers.get("flash.cpuid") ? "flash" : null,
    firmwareDrive: radioYml === null && markers.get("INFO_UF2.TXT")!,
    scripts
  };
  return result;
}

async function recogniseCard(card: CardView): Promise<CardInfo> {
  const result = await identifyCard(card);
  if (result.system === "EdgeTX") {
    // SCRIPTS and SCRIPTS/TOOLS are listed once: they say which of the layouts, the entry and the
    // Lua Scripts are there at all, so none of them is looked up as a file and as a folder.
    await card.list("SCRIPTS");
    await card.list("SCRIPTS/TOOLS");
    const entry = await card.evidence("SCRIPTS/TOOLS/rfsuite.lua");
    const layouts: InstalledPackage[] = [];
    for (const layout of coreLayouts) {
      // Older layouts are still read where they are there: the entry may start one of them, and
      // the others are named as previous code. SCRIPTS/RFSUITE/core is not covered by a listing:
      // its version file is read directly, and the folder looked up only when that is missing.
      const here = card.known(layout);
      if (here === null || here === "file") continue;
      const info = await card.evidence(layout + "/lib/version.lua");
      if (info === null) {
        if (here === "directory" || await card.has(layout, "directory")) result.leftovers.push(layout);
        continue;
      }
      const stamp = await card.evidence(layout + "/build.txt"), locale = await card.evidence(layout + "/lib/system_locale.lua");
      const build = stamp === UNREADABLE ? null : stamp?.trim() || null;
      layouts.push({ id: "edgetx-suite", layout,
        version: suiteBuildVersion(suiteVersion(info), build),
        language: pick(locale, /local BAKED\s*=\s*"([\w-]+)"/),
        build, ...(stamp === UNREADABLE || locale === UNREADABLE ? { uncertain: true as const } : {}) });
    }
    const active = layouts.find((installed) => entry?.toLowerCase().includes(key(installed.layout!))) ?? layouts[0];
    if (active) {
      if (entry === UNREADABLE && layouts.length > 1) active.uncertain = true;
      result.packages.push({ ...active, ...await contractIn(card, active.layout + "/widgets/dashboard/theme_api.lua") });
      for (const inactive of layouts) if (inactive !== active) result.leftovers.push(inactive.layout!);
    }
    if (await card.has("SCRIPTS/RF2", "directory")) {
      const rf2 = await card.evidence("SCRIPTS/RF2/rf2.lua");
      // Only a card whose rf2.lua names no version is asked for the older file; not one whose rf2.lua cannot be read.
      const ui = rf2 !== UNREADABLE && scriptsVersion(rf2) === null ? await card.evidence("SCRIPTS/RF2/ui.lua") : null;
      // An rf2.lua is the package's; a ui.lua alone only if it names the package's version.
      if (rf2 !== null || scriptsVersion(null, ui) !== null) result.packages.push({ id: "lua-scripts", version: scriptsVersion(rf2, ui), language: "all", build: null });
      else result.leftovers.push("SCRIPTS/RF2");
    }
  } else if (result.system === "Ethos") {
    const layout = "scripts/rfsuite";
    await card.list("scripts");
    const main = await card.evidence(layout + "/main.lua");
    if (main !== null) {
      const { version: installedVersion, suffix } = ethosVersion(main);
      const audio = await card.names(layout + "/audio");
      const folders = (audio ?? []).filter((entry) => entry.kind === "directory" &&
        /^[a-z]{2}(?:-[a-z]{2})?$/.test(entry.name)).map((entry) => entry.name);
      // An English package holds audio/en alone, one in another language audio/en and its own.
      const languages = folders.length === 2 ? folders.filter((name) => name !== "en") : folders;
      result.packages.push({ id: "ethos-suite", layout, version: installedVersion,
        language: languages.length === 1 ? languages[0] : null, build: suffix || null, ...(audio ? {} : { uncertain: true as const }),
        ...await contractIn(card, layout + "/widgets/dashboard/theme_contract.lua") });
    } else if (await card.has(layout, "directory")) result.leftovers.push(layout);
  }
  return result;
}
