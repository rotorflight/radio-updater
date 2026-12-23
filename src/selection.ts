// What a package row offers and preselects. The desktop app implements the same rule in
// standalone/core.py; test/selection-cases.json holds the cases both must pass.
import type { Channel, Release } from "./model.js";

const channelOrder: Record<Channel, number> = { release: 0, candidate: 1, snapshot: 2, local: 3 };

export interface Installed { version?: string | null; language?: string | null; uncertain?: boolean }

// Numbers compare as numbers of any length (as digit strings), text without regard to case;
// the Python side uses the same key.
function compareNatural(a: string, b: string): number {
  const x = a.match(/\d+|\D+/g) ?? [], y = b.match(/\d+|\D+/g) ?? [];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const p = x[i], q = y[i], pd = /^\d/.test(p), qd = /^\d/.test(q);
    if (pd !== qd) return pd ? -1 : 1;
    if (pd) {
      const m = p.replace(/^0+(?=\d)/, ""), n = q.replace(/^0+(?=\d)/, "");
      if (m.length !== n.length) return m.length - n.length;
      if (m !== n) return m < n ? -1 : 1;
    } else {
      const m = p.toLowerCase(), n = q.toLowerCase();
      if (m !== n) return m < n ? -1 : 1;
    }
  }
  return x.length - y.length;
}

/** Releases first, then release candidates and snapshots; newest first within each. */
export function sortReleases(releases: Release[]): Release[] {
  return [...releases].sort((a, b) => channelOrder[a.channel] - channelOrder[b.channel] ||
    Date.parse(b.published ?? "1970-01-01") - Date.parse(a.published ?? "1970-01-01") ||
    compareNatural(b.version, a.version));
}

/** Without "Include test versions" a row offers releases only. */
export function visibleReleases(releases: Release[], includeTest: boolean): Release[] {
  return sortReleases(releases).filter((release) => includeTest || release.channel === "release");
}

/** The translation key of the hint a row shows when it offers nothing, or "" when it offers something. */
export function emptyHint(releases: Release[], includeTest: boolean): string {
  if (visibleReleases(releases, includeTest).length) return "";
  return releases.length ? "packages.hintTestOnly" : "packages.hintNothing";
}

/** The version shown in the list; a test version says what it is (words from the translation). */
export function versionLabel(release: Pick<Release, "channel" | "version">, words = { candidate: "release candidate", snapshot: "snapshot" }): string {
  return release.version + (release.channel === "candidate" ? " (" + words.candidate + ")" : release.channel === "snapshot" ? " (" + words.snapshot + ")" : "");
}

/** What a version's text says about its age: its numbers and, before a release, the candidate's number.
 * null for a text without a rank: a dated snapshot (its number names a coming release, not what was
 * published before it), a development build, a version that cannot be read. The Lua Scripts wrote
 * "2.0 - 240229" up to 2.1.0; there the date only follows the number. */
function rank(version: string | null | undefined): { numbers: bigint[]; candidate: bigint | null } | null {
  const match = version && version.length <= 81 ? /^([0-9]+(?:\.[0-9]+)*)(?:[-.]RC([0-9]+)| - [0-9]{6})?$/i.exec(version) : null;
  return match && { numbers: match[1].split(".").map(BigInt), candidate: match[2] ? BigInt(match[2]) : null };
}

/** Above 0 when `a` is the newer version, below 0 when it is the older one, 0 for the same one, null when that is not known. */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const x = rank(a), y = rank(b);
  if (!x || !y) return null;
  for (let i = 0; i < Math.max(x.numbers.length, y.numbers.length); i++) {
    const p = x.numbers[i] ?? 0n, q = y.numbers[i] ?? 0n;
    if (p !== q) return p > q ? 1 : -1;
  }
  if (x.candidate === y.candidate) return 0;
  if (x.candidate === null || y.candidate === null) return x.candidate === null ? 1 : -1;
  return x.candidate > y.candidate ? 1 : -1;
}
const isNewer = (a: string | null | undefined, b: string | null | undefined) => (compareVersions(a, b) ?? 0) > 0;

/** The highest version, whatever its date; of those without a rank the first in the list, and only if there is no other. */
function newest(releases: Release[]): Release | undefined {
  const ranked = releases.filter((release) => rank(release.version));
  return ranked.reduce<Release | undefined>((best, release) => !best || isNewer(release.version, best.version) ? release : best, undefined) ?? releases[0];
}

/** The version of `offered` meant for a card that holds `version`: the newest release. Test versions
 * count only where no release is offered or the card's version is newer than all of them, so a release
 * never moves to a test version by itself. A version without a rank stays where it is offered.
 * `visible`: every version shown, of which `offered` may be those in one language. */
function targetFor(offered: Release[], version?: string | null, visible = offered): Release | undefined {
  const releases = (list: Release[]) => list.filter((entry) => entry.channel === "release");
  const release = newest(releases(offered)), highest = newest(releases(visible));
  if (version && !rank(version)) return offered.find((entry) => entry.version === version) ?? release ?? (highest ? undefined : newest(offered));
  return highest && !isNewer(version, highest.version) ? release : newest(offered);
}
/** The versions in the card's language; all of them when the card names none. */
const inLanguage = (visible: Release[], language?: string | null) =>
  language ? visible.filter((release) => release.language === language || release.language === "all") : visible;

/** How the version on the card stands to those offered. "newer": than all of them; "incomparable": one of
 * the two has no rank; "unreadable": the card names no version; "uncertain": something else about the
 * package could not be read; "language": none meant for the card is in its language. */
export type StandingState = "none" | "update" | "current" | "newer" | "incomparable" | "unreadable" | "uncertain" | "language";
export interface Standing {
  state: StandingState;
  /** The version meant for the card, in its language. */
  target?: Release;
  /** A newer version that is not offered in the card's language. */
  elsewhere?: Release;
  /** A newer test version beside an up-to-date release, while test versions are shown. */
  test?: Release;
}
export function standing(visible: Release[], installed?: Installed | null): Standing {
  if (!installed || !visible.length) return { state: "none" };
  const version = installed.version, own = inLanguage(visible, installed.language);
  const target = targetFor(own, version, visible), overall = targetFor(visible, version);
  if (!target) return { state: "language", elsewhere: overall };
  const elsewhere = overall && isNewer(overall.version, target.version) && isNewer(overall.version, version) ? overall : undefined;
  if (installed.uncertain) return { state: "uncertain", target, elsewhere };
  // Every version text starts with a digit; anything else says that there is none.
  if (!version || !/^[0-9]/.test(version)) return { state: "unreadable", target, elsewhere };
  const order = compareVersions(target.version, version);
  // The same text is the same version; without a rank it is the newest one only where nothing else is offered as a release.
  const same = order === 0 || (order === null && target.version === version && target === newest(own) && !visible.some((release) => release.channel === "release"));
  if (!same) return { state: order === null ? "incomparable" : order > 0 ? "update" : "newer", target, elsewhere };
  const test = newest(own.filter((release) => release.channel !== "release" && isNewer(release.version, version)));
  return { state: "current", target, elsewhere, test };
}

/** The version picked by hand, else the one meant for the card in the installed language, else the newest
 * version in the language the pilot once chose for this package (`remembered`), else in English.
 * A version without the remembered language is not passed over for an older one that has it. */
export function preferredRelease(visible: Release[], installed?: Installed | null, picked?: string | null, remembered?: string | null): Release | undefined {
  const version = installed?.version, best = targetFor(visible, version);
  return visible.find((release) => release.file === picked) ??
    (installed?.language ? targetFor(inLanguage(visible, installed.language), version, visible) : undefined) ??
    visible.find((release) => release.tag === best?.tag && release.language === remembered) ??
    visible.find((release) => release.tag === best?.tag && release.language === "en") ??
    // What is on the card is not offered an older version for the sake of English.
    (installed ? best : targetFor(visible.filter((release) => release.language === "en" || release.language === "all"), version, visible)) ?? best;
}

/** Why "Install selected packages" cannot be pressed, as a translation key; "" when it can. `card`: the
 * system of the chosen card, null without one; `ticked`: a package of the open tab is ticked; `ready`:
 * at least one of those can be had right now. */
export function installReason({ card, tab, pending, offline, ticked, ready }:
    { card: string | null; tab: string; pending: boolean; offline: boolean; ticked: boolean; ready: boolean }): string {
  if (card === null) return "reason.noCard";
  if (pending) return "reason.pending";
  if (card === "unknown") return "reason.unknownCard";
  if (card !== tab) return "reason.otherCard";
  if (offline) return "reason.offline";
  if (!ticked) return "reason.nothingTicked";
  return ready ? "" : "reason.notReady";
}

/** What a row shows: a version (its tag) or a development build (its branch), and the language, "" while that is looked up. */
export interface Shown { id: string; language: string; development?: boolean }
/** The tick the pilot set or took away, and what the row showed then. */
export interface Tick { on: boolean; given: Shown }
/** Whether a package is ticked, and whether the pilot's own tick still counts. Without one, a package on
 * the card is ticked, unless what the list offers could be a step back, is or may be in another language or
 * is a development build. A tick taken away stays away. A tick the pilot set holds for what it was given for;
 * for a package that is not on the card also for another version in the same language. */
export function ticked(installed: boolean, state: StandingState, shown: Shown, tick?: Tick | null): { ticked: boolean; kept: boolean } {
  if (tick && !tick.on) return { ticked: false, kept: true };
  if (tick) {
    const { given } = tick, language = given.language === shown.language, development = !!given.development || !!shown.development;
    if (given.id === shown.id && !!given.development === !!shown.development && (language || !given.language || !shown.language)) return { ticked: true, kept: true };
    if (!installed && language && !development) return { ticked: true, kept: true };
  }
  return { ticked: installed && !shown.development && state !== "newer" && state !== "incomparable" && state !== "uncertain" && state !== "language", kept: false };
}
