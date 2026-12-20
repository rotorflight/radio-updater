// What a package row offers and preselects. The desktop app implements the same rule in
// standalone/core.py; test/selection-cases.json holds the cases both must pass.
import type { Channel, Release } from "./model.js";

const channelOrder: Record<Channel, number> = { release: 0, candidate: 1, snapshot: 2, local: 3 };

export interface Installed { version?: string | null; language?: string | null }

/** Releases first, then release candidates and snapshots; newest first within each. */
export function sortReleases(releases: Release[]): Release[] {
  return [...releases].sort((a, b) => channelOrder[a.channel] - channelOrder[b.channel] ||
    Date.parse(b.published ?? "1970-01-01") - Date.parse(a.published ?? "1970-01-01") ||
    b.version.localeCompare(a.version, undefined, { numeric: true }));
}

/** Without "Include test versions" a row offers releases only. */
export function visibleReleases(releases: Release[], includeTest: boolean): Release[] {
  return sortReleases(releases).filter((release) => includeTest || release.channel === "release");
}

/** The hint a row shows when it offers nothing, or "" when it offers something. */
export function emptyHint(releases: Release[], includeTest: boolean): string {
  if (visibleReleases(releases, includeTest).length) return "";
  return releases.length ? "Only test versions are published yet. Tick Include test versions to see them."
    : "No published package in the current catalogue. A verified local ZIP can be used.";
}

/** The version shown in the list; a test version says what it is. */
export function versionLabel(release: Release): string {
  return release.version + (release.channel === "candidate" ? " (release candidate)" : release.channel === "snapshot" ? " (snapshot)" : "");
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
