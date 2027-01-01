// The dashboard themes of the themes repository: the list the page build publishes (tools/theme_index.py),
// what a row offers, and the small writer that puts one theme into the pilot's user folder. The desktop app
// implements the same in standalone/themes.py; test/theme-cases.json holds the cases both must pass.
//
// A theme has no journal. It is a few files, and RFSuite does not take a folder without init.lua for a theme:
// so the record (installed.json) says "installing" first, init.lua is removed before anything else changes and
// comes back last (and widget.lua beside it, see STARTS). An installation cut short leaves a folder the updater knows as its own and unfinished;
// installing the theme again finishes it. Nothing outside the theme's own folder is written or removed.
import type { CardInfo, CardStore, Entry, FileRecord, InstalledPackage, PackageId, PreparedFile, ProgressListener, RadioSystem } from "./model.js";
import { limited, type RetryOptions, tryAgain } from "./retry.js";
import { readResponse, tagPattern } from "./catalog.js";
import { encoder, isHash, sha256 } from "./hash.js";
import { checkUniquePaths, key, validPath } from "./paths.js";
import { compareVersions } from "./selection.js";
import { inOperation, writeVerified } from "./store.js";
import { identify, recognise } from "./recognise.js";
import { pendingTransaction } from "./transaction.js";
import { debug, note, traced } from "./trace.js";

export interface ThemeTexts { texts?: Record<string, Record<string, string>>; partly?: string[]; missing?: string[] }
/** What is new in a version of a theme. */
export interface ThemeChange { version: string; text: string }
export interface Theme {
  id: string; name: string; description: string; version: string; maintainers: string[];
  /** The version of RFSuite's theme contract it needs. */
  contract: number;
  /** The suite releases it was tested with, by their tags. */
  tested: string[];
  /** Whether the Rotorflight team maintains it: from a list in the themes repository, not from the theme. */
  maintained: boolean;
  /** What to expect of it, in English like its description, and what is new, the newest version first: where it says so. */
  about?: string; changes?: ThemeChange[];
  resolutions: string[]; status: "active" | "unmaintained"; size: number;
  files: FileRecord[]; pictures: FileRecord[];
  /** Per suite release, or under MAIN alone: what stands for the theme's translation markers. */
  suites: Record<string, ThemeTexts>;
}
/** `contract`: the version of the theme contract it has, 0 for none. `contractFrom`: the oldest one it still serves, 1 where it does not say so. */
export interface SuiteRelease { tag: string; contract: number; contractFrom?: number }
export interface ThemeIndex { format: 1; generatedAt: string; commit: string; themes: Theme[]; suites: SuiteRelease[] }
/** installed.json in the folder of a theme the updater installed; the radio never reads it. */
export interface ThemeRecord { format: 1; state: "installing" | "installed"; id: string; name: string; version: string; commit: string; suite: string; language: string; files: FileRecord[];
  /** While it is installing: the files that were there before and are not of this version. */
  before?: FileRecord[] }
/** What differs between the themes of the two suites (the desktop app's ThemeSystem); the rest is one code for both. */
export interface ThemeSystem {
  name: RadioSystem;
  /** The suite they belong to. */
  suite: PackageId;
  /** The list, <published>.json, and the folder of its files. */
  published: string;
  /** A suite that names no language is an English one; else it is not known which one it is. */
  english: boolean;
  /** Pilots know of them. Else nothing is said while there is none to be had, whatever the reason. */
  announced: boolean;
  /** One word above them says so. */
  experimental: boolean;
}
export const themeSystems: Record<RadioSystem, ThemeSystem> = {
  EdgeTX: { name: "EdgeTX", suite: "edgetx-suite", published: "themes", english: true, announced: true, experimental: false },
  Ethos: { name: "Ethos", suite: "ethos-suite", published: "themes-ethos", english: false, announced: false, experimental: true }
};
/** RFSuite on the card: a published release, or a development build, which has no tag but names its version. */
export type ThemeSuite = { contract: number; contractFrom?: number; language: string } & ({ tag: string } | { tag: null; version: string });
/** Where a theme has its texts that was tested on the suite's main branch, since no release has its contract yet. For RFSuite for
 * Ethos; goes, with all that names it here, in standalone/ and in tools/theme_index.py, as soon as that suite has published a
 * release with the theme contract and no theme's `suite.tested` is ["master"] any more. */
const MAIN = "master";
/** A folder among the pilot's themes; without a record it is the pilot's own. */
export interface InstalledTheme { folder: string; record: ThemeRecord | null }

const ID = /^[a-z0-9][a-z0-9-]{1,23}$/;
/** Names of files: the same in every program and on every card. */
const PLAIN = /^[ -~]{1,200}$/;
const PICTURES = "preflight.png inflight.png postflight.png";
const RECORD = "installed.json", ENTRY = "init.lua";
/** What a dashboard starts a theme with: init.lua, and widget.lua where init.lua is missing or names no file for a
 * phase. In this order they go, before anything else, and in the opposite one they come back, after everything else. */
const STARTS = [ENTRY, "widget.lua"];
// A byte order mark stays what it is, as in the desktop app.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const maxIndexBytes = 8 * 1024 * 1024, maxFiles = 400, maxBytes = 1024 * 1024, maxRecordBytes = 256 * 1024;
const NEW_USER = "SCRIPTS/RFSUITE/user", OLD_USER = "SCRIPTS/TOOLS/rfsuite.user", ETHOS_USER = "scripts/rfsuite.user";

// ---- the list

const isText = (value: unknown, longest = 200): value is string => typeof value === "string" && value.length > 0 && [...value].length <= longest; // characters, as Python counts them
const texts = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 200 && value.every((item) => isText(item));
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
function fileRecords(value: unknown): value is FileRecord[] {
  if (!Array.isArray(value) || !value.length || value.length > maxFiles) return false;
  let total = 0;
  for (const file of value) {
    if (!file || typeof file.path !== "string" || !PLAIN.test(file.path) || !count(file.size) || !isHash(file.sha256)) return false;
    total += file.size;
  }
  checkUniquePaths(value.map((file) => file.path));
  return total <= maxBytes;
}
/** A name the updater, a browser or macOS writes to beside a theme's files, as a file or as a folder. */
const reserved = (file: FileRecord) => key(file.path).split("/").some((name) => [RECORD, ".ds_store"].includes(name) || name.startsWith("._") || name.endsWith(".crswap"));
const plainObject = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);

const isChange = (value: unknown) => plainObject(value) && isText(value.version) && isText(value.text, 1000);
/** The list as the page build writes it; anything else is refused as a whole. Only `about` and `changes` are words
 * nothing depends on: one that is not as expected counts as not there, so that a list of later years still opens. */
export function validateThemeIndex(value: unknown): ThemeIndex {
  const refuse = (): never => { throw new Error("Invalid list of themes."); };
  if (!plainObject(value) || value.format !== 1 || typeof value.generatedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value.generatedAt) || !Number.isFinite(Date.parse(value.generatedAt)) ||
      !/^[0-9a-f]{40}$/.test(value.commit) || !Array.isArray(value.themes) || value.themes.length > 1000 || !Array.isArray(value.suites)) return refuse();
  for (const suite of value.suites) if (!plainObject(suite) || typeof suite.tag !== "string" || !tagPattern.test(suite.tag) || !count(suite.contract) || (suite.contractFrom !== undefined && !count(suite.contractFrom))) refuse();
  const ids = new Set<string>();
  for (const theme of value.themes) {
    if (!plainObject(theme) || typeof theme.id !== "string" || !ID.test(theme.id) || ids.has(theme.id) || !isText(theme.name) || !isText(theme.description) ||
        !isText(theme.version) || !texts(theme.maintainers) || !count(theme.contract) || theme.contract < 1 || !texts(theme.tested) || !texts(theme.resolutions) ||
        typeof theme.maintained !== "boolean" || (theme.status !== "active" && theme.status !== "unmaintained") || !count(theme.size) || !fileRecords(theme.files) || !fileRecords(theme.pictures) || theme.pictures.map((file) => file.path).join(" ") !== PICTURES ||
        !theme.files.some((file) => file.path === ENTRY) || theme.files.some(reserved) || !plainObject(theme.suites)) return refuse();
    ids.add(theme.id);
    if (!isText(theme.about, 3000)) delete theme.about;
    if (!Array.isArray(theme.changes) || !theme.changes.every(isChange)) delete theme.changes;
    for (const found of Object.values(theme.suites)) {
      if (!plainObject(found) || (found.missing === undefined) === (found.texts === undefined) || (found.missing === undefined ? !plainObject(found.texts) || !plainObject(found.texts.en) || !Array.isArray(found.partly) ||
          Object.values(found.texts).some((table) => !plainObject(table) || Object.values(table).some((text) => typeof text !== "string")) : !texts(found.missing))) refuse();
    }
  }
  return value as unknown as ThemeIndex;
}

/** The suite on the card as it was recognised; without its language not everything about it is known. */
export function suiteOnCard(system: ThemeSystem, card: Pick<CardInfo, "packages">): InstalledPackage | undefined {
  const found = card.packages.find((entry) => entry.id === system.suite);
  return found && !found.language && !system.english ? { ...found, uncertain: true } : found;
}
/** The suite on the card: the published release of its version, unless the card names another version of the contract than
 * the list does for it; else, where the card names one, a development build. Null when it is neither or not everything about it
 * could be read. A number published both as a release and as a snapshot is the release. */
export function suiteRelease(index: ThemeIndex, installed: Pick<InstalledPackage, "version" | "language" | "uncertain" | "contract"> | undefined): ThemeSuite | null {
  if (!installed?.version || installed.uncertain) return null;
  const { version, contract } = installed, language = installed.language ?? "en";
  for (const tag of ["release/" + version, "snapshot/" + version]) {
    const found = index.suites.find((suite) => suite.tag === tag && (!contract || suite.contract === contract));
    if (found) return { ...found, language };
  }
  return contract ? { tag: null, version, contract, language } : null;
}

const serves = (suite: SuiteRelease, contract: number) => suite.contract >= contract && (suite.contractFrom ?? 1) <= contract;
/** The oldest release a theme of that contract is made for, null while none is published. The list has the newest first. */
export function neededRelease(index: ThemeIndex, contract: number): string | null {
  return index.suites.findLast((suite) => serves(suite, contract))?.tag ?? null;
}
/** What is put into a theme's files on that suite. For a development build the newest release that serves the theme and has all its
 * texts, else the main branch: the texts need not be those of the build, they only have to be there. One too old for the theme has
 * texts for it as well, which are not taken. */
export function themeTexts(index: ThemeIndex, theme: Theme, suite: Pick<ThemeSuite, "tag">): ThemeTexts | undefined {
  if (suite.tag !== null) return theme.suites[suite.tag];
  return [...index.suites.filter((release) => serves(release, theme.contract)).map(({ tag }) => tag), MAIN].map((tag) => theme.suites[tag]).find((found) => found?.texts);
}

// ---- what a row offers

export type ThemeState = "new" | "current" | "update" | "unfinished" | "own" | "gone";
export interface ThemeOffer {
  state: ThemeState; action: "install" | "update" | null; remove: boolean;
  /** What is to be said about it, as the last part of a translation key (themes.note.*). */
  notes: ("contract" | "texts" | "newer" | "older" | "untested" | "partly" | "unmaintained" | "language")[];
}
/** What the pilot is told once more before the theme is installed: it is made for a newer suite, or for an older one. */
export const themeWarnings = (offer: ThemeOffer) => offer.notes.filter((note) => note === "newer" || note === "older");
const versionOf = (tag: string) => tag.slice(tag.indexOf("/") + 1);
const versionOn = (suite: ThemeSuite) => suite.tag === null ? suite.version : versionOf(suite.tag);
/** The language a theme's texts are put in: the suite's, else English. */
export const themeLanguage = (found: ThemeTexts | undefined, language: string) => found?.texts && Object.hasOwn(found.texts, language) ? language : "en";

/** `theme`: as the list has it, null for an installed one it no longer has. `suite`: null when no theme can be
 * installed on this card, whatever the reason; what is installed can still be removed. `index`: null only without a list. */
export function themeOffer(index: ThemeIndex | null, theme: Theme | null, suite: ThemeSuite | null, installed: InstalledTheme | null): ThemeOffer {
  const record = installed?.record ?? null;
  const state: ThemeState = !installed ? "new" : !record ? "own" : record.state !== "installed" ? "unfinished" : !theme ? "gone" : "current";
  const offer: ThemeOffer = { state, action: null, remove: !!record, notes: [] };
  if (!theme) return offer;
  if (theme.status === "unmaintained") offer.notes.push("unmaintained");
  if (!suite || !index) return offer;
  const found = themeTexts(index, theme, suite), newer = theme.contract > suite.contract;
  if (!suite.contract || !found?.texts) { offer.notes.unshift(newer ? "contract" : "texts"); return offer; }
  if (newer) offer.notes.unshift("newer");
  else if (theme.contract < (suite.contractFrom ?? 1)) offer.notes.unshift("older");
  // A newer suite goes on serving the theme: the contract says so. Of a development build the word above the themes says it.
  else if (suite.tag !== null && theme.tested.every((tag) => (compareVersions(versionOf(tag), versionOn(suite)) ?? 0) > 0)) offer.notes.push("untested");
  const language = themeLanguage(found, suite.language);
  if (language !== suite.language || found.partly?.includes(language)) offer.notes.push("partly");
  if (state !== "current") { offer.action = "install"; return offer; }
  const later = compareVersions(theme.version, record!.version) ?? 0;
  if (later > 0) { offer.state = "update"; offer.action = "update"; }
  else if (later === 0 && record!.language !== language) { offer.state = "update"; offer.action = "update"; offer.notes.push("language"); }
  return offer;
}

/** Whether a theme is ticked, and where it stands: below its suite what the updater installed and what was chosen, among
 * the further ones what it did not install, chosen or not. `tick`: as the pilot set it, undefined where nothing was
 * chosen. An update is ticked until the pilot takes that away, as with a package, but for one that is not made for this suite. Whatever is ticked stands below the
 * suite, so nothing is installed that is not in sight there. */
export function themePlace(offer: ThemeOffer, tick: boolean | undefined): { ticked: boolean; below: boolean; further: boolean } {
  return { ticked: !!offer.action && (tick ?? (offer.action === "update" && !themeWarnings(offer).length)), below: offer.remove || !!tick, further: !offer.remove };
}

/** What is new in a theme: with an update all since the version on the card (`since`), else the last three versions. */
export function themeNews(theme: Theme, offer: ThemeOffer, record: ThemeRecord | null): { since: string | null; changes: ThemeChange[] } {
  const all = theme.changes ?? [], newer = offer.action === "update" ? all.filter((change) => (compareVersions(change.version, record!.version) ?? 0) > 0) : [];
  return newer.length ? { since: record!.version, changes: newer } : { since: null, changes: all.slice(0, 3) };
}

// ---- the texts

const START = "@i18n";
/** A Lua file with its translation markers replaced. A marker never reaches the card: one without a text stops it. */
export function putTextsIn(bytes: Uint8Array, table: Record<string, string>): Uint8Array {
  const source = decoder.decode(bytes);
  if (!source.includes(START)) return bytes;
  const result = source.replace(/@i18n\([^()@]*\)(?::upper\(\))?@/g, (marker) => Object.hasOwn(table, marker) ? table[marker]! : marker);
  if (result.includes(START)) throw new Error("A text of the theme is missing.");
  return encoder.encode(result);
}

// ---- downloads

const silentAfterMs = 20_000, DOWNLOADS = 6;
/** What was published when the list was loaded is no longer there: the list has to be loaded again. */
export class ThemesChanged extends Error { constructor() { super("The published themes have changed."); this.name = "ThemesChanged"; } }

export async function loadThemeIndex(system: ThemeSystem, base: URL, options: RetryOptions = {}): Promise<ThemeIndex> {
  return tryAgain(() => limited(silentAfterMs, async (signal, alive) => {
    const response = await fetch(new URL(system.published + ".json", base), { cache: "no-store", signal });
    return validateThemeIndex(JSON.parse(decoder.decode(await readResponse(response, maxIndexBytes, alive))));
  }), options);
}
async function published(system: ThemeSystem, base: URL, index: ThemeIndex, theme: Theme, file: FileRecord, options: RetryOptions): Promise<Uint8Array> {
  const url = new URL([system.published, index.commit, theme.id, "radio", ...file.path.split("/")].map(encodeURIComponent).join("/"), base);
  return tryAgain(() => limited(silentAfterMs, async (signal, alive) => {
    const response = await fetch(url, { signal });
    if (response.status === 404) throw new ThemesChanged();
    const bytes = await readResponse(response, file.size, alive);
    if (bytes.length !== file.size || await sha256(bytes) !== file.sha256) throw new Error("File verification failed: " + file.path);
    return bytes;
  }), options);
}

/** Every file of a theme, checked, with its texts put in: complete before the card is touched. */
export async function prepareTheme(system: ThemeSystem, base: URL, index: ThemeIndex, theme: Theme, suite: ThemeSuite, listener: ProgressListener = () => {}, options: RetryOptions = {}): Promise<PreparedFile[]> {
  const found = themeTexts(index, theme, suite);
  if (!found?.texts) throw new Error("A text of the theme is missing.");
  const table = found.texts[themeLanguage(found, suite.language)]!, files = new Array<PreparedFile>(theme.files.length);
  let done = 0, next = 0, first: { error: unknown } | null = null;
  // A theme can have hundreds of small pictures: a few at a time.
  const worker = async () => {
    while (!first && next < files.length) {
      const at = next++, file = theme.files[at]!;
      try {
        const original = await published(system, base, index, theme, file, options), bytes = file.path.toLowerCase().endsWith(".lua") ? putTextsIn(original, table) : original;
        files[at] = { path: file.path, size: bytes.length, sha256: await sha256(bytes), bytes };
        if (!first) listener({ phase: "Downloading theme", done: ++done, total: files.length, detail: file.path });
      } catch (error) { first ??= { error }; }
    }
  };
  listener({ phase: "Downloading theme", done, total: files.length });
  // One that fails ends the others with their file; they are waited for, and the first error counts.
  await Promise.all(Array.from({ length: DOWNLOADS }, worker));
  if (first) throw (first as { error: unknown }).error;
  return files;
}

// ---- the card

/** The folder RFSuite reads the pilot's themes from: on Ethos always the same, on EdgeTX by its own rule (its
 * lib/require.lua), the old user folder while it is there and the new one does not say that the data was moved. */
export async function themesFolder(system: ThemeSystem, store: CardStore): Promise<string> {
  if (system.name === "Ethos") return ETHOS_USER + "/dashboard";
  const old = await store.kind(OLD_USER, "directory") === "directory" && await store.kind(NEW_USER + "/moved.txt") !== "file";
  return (old ? OLD_USER : NEW_USER) + "/dashboard";
}

function readRecord(bytes: Uint8Array | null, folder: string): ThemeRecord | null {
  if (!bytes || bytes.length > maxRecordBytes) return null;
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!plainObject(value) || value.format !== 1 || (value.state !== "installing" && value.state !== "installed") || value.id !== key(folder) || !ID.test(value.id) ||
        !isText(value.name) || !isText(value.version) || !isText(value.suite) || !isText(value.language) || typeof value.commit !== "string" || !/^[0-9a-f]{40}$/.test(value.commit) ||
        !fileRecords(value.files) || !value.files.some((file) => file.path === ENTRY) || value.files.some(reserved)) return null;
    return value as unknown as ThemeRecord;
  } catch { return null; }
}
/** Nothing but what an installation leaves that was cut short before its record had any content. */
const nothingIn = (entries: readonly Entry[]) => entries.every((entry) => entry.kind === "file" && [RECORD, RECORD + ".crswap", ".ds_store"].includes(ownName(entry.name)));
/** The name a companion file of macOS ("._name") belongs to, else the name itself. */
const ownName = (name: string) => key(name).replace(/^\._/, "");

/** `bytes`: what the record was read from, null when there is none. */
interface Found extends InstalledTheme { bytes: Uint8Array | null }
async function lookAt(store: CardStore, base: string, folder: string): Promise<Found | null> {
  const entries = await store.list(base + "/" + folder), named = entries.some((entry) => key(entry.name) === RECORD && entry.kind === "file");
  const bytes = named ? await store.read(base + "/" + folder + "/" + RECORD) : null, record = readRecord(bytes, folder);
  if (!record && !bytes?.length && nothingIn(entries)) return null;
  return { folder, record, bytes };
}
/** The pilot's themes by the name of their folder in small letters. */
export async function installedThemes(system: ThemeSystem, store: CardStore): Promise<Map<string, InstalledTheme>> {
  return inOperation(store, async () => {
    const base = await themesFolder(system, store), found = new Map<string, InstalledTheme>();
    if (await store.kind(base, "directory") !== "directory") return found;
    for (const entry of await store.list(base)) {
      if (entry.kind !== "directory" || entry.name.startsWith(".")) continue;
      const theme = await lookAt(store, base, entry.name);
      if (theme && found.has(key(entry.name))) throw new Error("Ambiguous casing: " + entry.name);
      if (theme) found.set(key(entry.name), { folder: theme.folder, record: theme.record });
    }
    return found;
  });
}

interface Tree { files: string[]; folders: string[] }
/** Everything in a theme's folder, relative to it; the folders with the deepest first. */
async function walk(store: CardStore, root: string): Promise<Tree> {
  const files: string[] = [], folders: string[] = [], pending = [""];
  while (pending.length) {
    const at = pending.pop()!;
    for (const entry of await store.list(at ? root + "/" + at : root)) {
      const path = at ? at + "/" + entry.name : entry.name;
      if (entry.kind === "directory") { folders.unshift(path); pending.push(path); } else files.push(path);
    }
  }
  return { files, folders };
}
/** Left there by macOS or by a writer beside a file or folder of the theme, not by the pilot. `known`: what the
 * theme's record names, in small letters; `there`: what else is in the folder, which macOS adds to as well. */
function leftByTheSystem(path: string, known: ReadonlySet<string>, there: ReadonlySet<string> = known): boolean {
  const at = path.lastIndexOf("/") + 1, folder = key(path.slice(0, at)), name = key(path.slice(at)), owner = ownName(name);
  return owner === ".ds_store" || owner !== name && (known.has(folder + owner) || there.has(folder + owner)) || name.endsWith(".crswap") && known.has(folder + owner.slice(0, -7));
}

/** What the pilot has to be asked before a theme's folder is replaced or removed: "own" when the updater did
 * not install what is there, "changed" when a file of it was changed, added or deleted since, null when it is as the
 * updater left it. `state` stands for the folder and every file in it, the record too: a yes is for that and nothing
 * else. Null as a whole: there is no theme. */
export type ThemeQuestion = { kind: "own" | "changed" | null; state: string } | null;
const CHANGED = "The theme's folder has changed. Read the card again.";
/** `shown`: the record of the installation the pilot was shown; another one by now is not what was meant. */
export async function themeQuestion(system: ThemeSystem, store: CardStore, id: string, shown?: ThemeRecord | null): Promise<ThemeQuestion> {
  return inOperation(store, async () => {
    const { question, record } = await look(store, await themesFolder(system, store), id);
    if (shown !== undefined && JSON.stringify(record) !== JSON.stringify(shown)) throw new Error(CHANGED);
    return question;
  });
}
/** What a record says of the files in the folder: those of its version, and while an installation is unfinished what
 * was there before it. */
function knownFiles(record: ThemeRecord | null): FileRecord[] {
  const before: unknown = record?.state === "installing" ? record.before : null;
  return [...record?.files ?? [], ...Array.isArray(before) ? before.filter((file): file is FileRecord => plainObject(file) && typeof file.path === "string" && typeof file.sha256 === "string") : []];
}
/** `present`: every file in the folder but the record and what the system left. */
interface Look { question: ThemeQuestion; record: ThemeRecord | null; present: FileRecord[] }
async function look(store: CardStore, base: string, id: string): Promise<Look> {
  const root = base + "/" + id, kind = await store.kind(root, "directory"), nothing: Look = { question: null, record: null, present: [] };
  if (!kind) return nothing;
  if (kind !== "directory") throw new Error("A file blocks a directory: " + root);
  const found = await lookAt(store, base, id);
  if (!found) return nothing;
  const { files, folders } = await walk(store, root), known = knownFiles(found.record), whole = found.record?.state === "installed";
  const names = new Set(found.record ? [RECORD, ...known.map((file) => key(file.path))] : []), present: FileRecord[] = [], there = new Set([...files, ...folders].map(key)), as = new Set<string>();
  // The record as it was read above: another one by now must not be in the state while this one is compared.
  const state = [root, found.bytes ? await sha256(found.bytes) : null];
  let changed = false;
  for (const path of files.sort()) {
    if (key(path) === RECORD || leftByTheSystem(path, names, there)) continue;
    const bytes = await store.read(root + "/" + path);
    if (!bytes) throw new Error("File changed during read: " + root + "/" + path);
    const digest = await sha256(bytes);
    state.push(path, digest); present.push({ path, size: bytes.length, sha256: digest });
    if (known.some((file) => key(file.path) === key(path) && file.sha256 === digest)) as.add(key(path));
    // Cut short, a file may be of the old or the new version, not there yet, or one of the new version made and not filled.
    else if (whole || bytes.length || !found.record?.files.some((file) => key(file.path) === key(path))) changed = true;
  }
  if (whole && !known.every((file) => as.has(key(file.path)))) changed = true;
  return { question: { kind: !found.record ? "own" : changed ? "changed" : null, state: await sha256(encoder.encode(JSON.stringify(state))) }, record: found.record, present };
}

/** `made`: the list and the suite an installation was prepared for. */
async function begin(system: ThemeSystem, store: CardStore, id: string, agreed: ThemeQuestion, made?: { index: ThemeIndex; suite: ThemeSuite }): Promise<{ root: string; record: ThemeRecord | null; present: FileRecord[] }> {
  if (!ID.test(id)) throw new Error("Invalid theme.");
  const card = await (made ? recognise(store) : identify(store));
  if (card.system !== system.name) throw new Error("Select the root of a " + system.name + " radio card.");
  if (await pendingTransaction(store)) throw new Error("Finish or cancel the existing updater transaction first.");
  if (made) { // another updater may have changed it since
    const installed = suiteOnCard(system, card), suite = suiteRelease(made.index, installed);
    if (installed?.uncertain) throw new Error("Not everything about RFSuite on the card could be read. Read the card again.");
    // The card says the version, not whether that was a release or a snapshot.
    const said = (one: ThemeSuite) => JSON.stringify([versionOn(one), one.tag === null, one.contract, one.language]);
    if (!suite || said(suite) !== said(made.suite)) throw new Error("RFSuite on the card has changed. Read the card again.");
  }
  const base = await themesFolder(system, store), { question, record, present } = await look(store, base, id);
  // The answer was for what was there when the pilot was asked.
  if (question?.state !== agreed?.state) throw new Error(CHANGED);
  return { root: base + "/" + id, record, present };
}
/** A record that says "installing", with what was there before as far as it is of another version: after a cut nothing
 * of that is asked about again. A pilot's own folder could have more than a record can hold; then it is. */
function unfinished(record: ThemeRecord, present: readonly FileRecord[]): ThemeRecord {
  const { before: _before, ...rest } = record, before = present.filter((file) => !record.files.some((other) => key(other.path) === key(file.path) && other.sha256 === file.sha256));
  const next: ThemeRecord = { ...rest, state: "installing", ...(before.length ? { before } : {}) };
  return readRecord(encoder.encode(JSON.stringify(next)), record.id) ? next : { ...rest, state: "installing" };
}
/** Empties a theme's folder but for `keep`; the files it is started with go first, so that RFSuite takes the rest for no theme. */
async function clear(store: CardStore, root: string, keep: ReadonlySet<string>) {
  if (await store.kind(root, "directory") !== "directory") return;
  for (const name of STARTS) if (await store.kind(root + "/" + name) === "file") await store.remove(root + "/" + name);
  const { files, folders } = await walk(store, root), kept = new Set<string>();
  for (const path of files) {
    if (keep.has(key(path))) { for (let at = key(path); at.includes("/");) kept.add(at = at.slice(0, at.lastIndexOf("/"))); }
    // A companion file may have gone with the file it belongs to; the store takes that for removed.
    else if (await store.kind(root + "/" + path)) await store.remove(root + "/" + path);
  }
  for (const path of folders) if (!kept.has(key(path)) && !(await store.list(root + "/" + path)).length) await store.remove(root + "/" + path, false, "directory");
}
async function writeRecord(store: CardStore, root: string, record: ThemeRecord) {
  const bytes = encoder.encode(JSON.stringify(record));
  await writeVerified(store, root + "/" + RECORD, bytes, { path: RECORD, size: bytes.length, sha256: await sha256(bytes) });
}

/** `agreed`: what themeQuestion() gave before the pilot said yes. Once it writes it runs to its end. */
export async function installTheme(system: ThemeSystem, store: CardStore, index: ThemeIndex, theme: Theme, suite: ThemeSuite, files: readonly PreparedFile[], agreed: ThemeQuestion,
    listener: ProgressListener = () => {}): Promise<void> {
  return inOperation(store, () => traced("installing theme " + theme.id, async () => {
    const { root, present } = await begin(system, store, theme.id, agreed, { index, suite });
    checkUniquePaths(files.map((file) => file.path));
    for (const file of files) validPath(root + "/" + file.path);
    const record: ThemeRecord = { format: 1, state: "installing", id: theme.id, name: theme.name, version: theme.version, commit: index.commit, suite: suite.tag ?? suite.version,
      language: themeLanguage(themeTexts(index, theme, suite), suite.language), files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })) };
    // What the updater could not read again would be taken for the pilot's own.
    if (!readRecord(encoder.encode(JSON.stringify(record)), theme.id)) throw new Error("This theme cannot be installed: its files are too many or too large.");
    let done = 0;
    const step = (detail: string) => { debug("theme " + theme.id + ": " + detail); listener({ phase: "Installing theme", done: done++, total: files.length + 2, detail }); };
    step(RECORD);
    await writeRecord(store, root, unfinished(record, present));
    await clear(store, root, new Set([RECORD]));
    for (const file of [...files.filter((file) => !STARTS.includes(key(file.path))), ...STARTS.toReversed().flatMap((name) => files.filter((file) => key(file.path) === name))]) {
      step(file.path);
      await writeVerified(store, root + "/" + file.path, file.bytes, file);
    }
    step(RECORD);
    await writeRecord(store, root, { ...record, state: "installed" });
    listener({ phase: "Installing theme", done, total: files.length + 2 });
    note("Theme installed: " + root + " " + theme.version + " (" + record.language + ", " + record.suite + ")");
  }));
}

/** Removes a theme the updater installed; its record goes last, so a removal cut short is known as unfinished and
 * can be done again. */
export async function removeTheme(system: ThemeSystem, store: CardStore, id: string, agreed: ThemeQuestion, listener: ProgressListener = () => {}): Promise<void> {
  return inOperation(store, () => traced("removing theme " + id, async () => {
    if (agreed?.kind === "own") throw new Error("Refusing to remove a theme the updater did not install.");
    const { root, record, present } = await begin(system, store, id, agreed);
    listener({ phase: "Removing theme", done: 0, total: 1 });
    if (!record) return;
    await writeRecord(store, root, unfinished(record, present));
    await clear(store, root, new Set([RECORD]));
    await store.remove(root + "/" + RECORD);
    // The companion of the record, on another computer than a Mac.
    for (const entry of await store.list(root)) if (entry.kind === "file" && leftByTheSystem(entry.name, new Set([RECORD]))) await store.remove(root + "/" + entry.name);
    if (!(await store.list(root)).length) await store.remove(root, false, "directory");
    listener({ phase: "Removing theme", done: 1, total: 1 });
    note("Theme removed: " + root);
  }));
}
