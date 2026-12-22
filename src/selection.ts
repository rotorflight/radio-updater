// What a package row offers and preselects. The desktop app implements the same rule in
// standalone/core.py; test/selection-cases.json holds the cases both must pass.
import type { Channel, Release } from "./model.js";

const channelOrder: Record<Channel, number> = { release: 0, candidate: 1, snapshot: 2, local: 3 };

export interface Installed { version?: string | null; language?: string | null }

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

/** The kept choice, else the installed version and language, else the installed language, else the
 * newest version in the language the pilot once chose for this package (`remembered`), else in English.
 * A version without the remembered language is not passed over for an older one that has it. */
export function preferredRelease(visible: Release[], installed?: Installed | null, previousFile?: string, remembered?: string | null): Release | undefined {
  const newest = visible.find((release) => release.language === "en" || release.language === "all") ?? visible[0];
  return visible.find((release) => release.file === previousFile) ??
    visible.find((release) => release.version === installed?.version && release.language === installed?.language) ??
    visible.find((release) => release.language === installed?.language) ??
    visible.find((release) => release.tag === visible[0]?.tag && release.language === remembered) ?? newest;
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

/** A package already on the card starts ticked; a choice the pilot made is kept. */
export function preselected(installed: unknown, previous?: boolean): boolean {
  return previous ?? !!installed;
}
