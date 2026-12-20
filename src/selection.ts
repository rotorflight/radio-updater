// What a package row offers and preselects. The desktop app implements the same rule in
// standalone/core.py; test/selection-cases.json holds the cases both must pass.
import type { Channel, Release } from "./model.js";

const channelOrder: Record<Channel, number> = { release: 0, candidate: 1, snapshot: 2, local: 3 };

export interface Installed { version?: string | null; language?: string | null }

// Numbers compare as numbers, text without regard to case; the Python side uses the same key.
function natural(version: string): [number, number, string][] {
  return (version.match(/\d+|\D+/g) ?? []).map((part) => /^\d+$/.test(part) ? [0, Number(part), ""] : [1, 0, part.toLowerCase()]);
}
function compareNatural(a: string, b: string): number {
  const x = natural(a), y = natural(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    for (let j = 0; j < 3; j++) if (x[i][j] !== y[i][j]) return x[i][j] < y[i][j] ? -1 : 1;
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

/** The kept choice, else the installed version and language, else the installed language, else English. */
export function preferredRelease(visible: Release[], installed?: Installed | null, previousFile?: string): Release | undefined {
  return visible.find((release) => release.file === previousFile) ??
    visible.find((release) => release.version === installed?.version && release.language === installed?.language) ??
    visible.find((release) => release.language === installed?.language) ??
    visible.find((release) => release.language === "en" || release.language === "all") ?? visible[0];
}

/** A package already on the card starts ticked; a choice the pilot made is kept. */
export function preselected(installed: unknown, previous?: boolean): boolean {
  return previous ?? !!installed;
}
