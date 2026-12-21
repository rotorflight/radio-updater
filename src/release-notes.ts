import type { Catalog, PackageId, ReleaseNote } from "./model.js";
import { policyFor } from "./policies.js";

/** Release notes are kept to this many characters; the release page has the rest. */
export const NOTES_MAX = 8000;

/** A release body as plain text: LF line ends, trimmed, cut at NOTES_MAX. It is only ever
 * shown as text, never as HTML or Markdown. */
export function cleanNotes(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.replace(/\r\n?/g, "\n").trim();
  return text.length > NOTES_MAX ? text.slice(0, NOTES_MAX).trimEnd() + "\n…" : text;
}

/** The release notes of a catalogue: one entry per package and tag, the body plain text. */
export function validateNotes(value: unknown): ReleaseNote[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 3000) throw new Error("Invalid release notes.");
  const seen = new Set<string>();
  return value.map((row) => {
    if (!row || typeof row !== "object" || typeof row.tag !== "string" || !/^(release|snapshot)\/[0-9][0-9A-Za-z.-]{0,80}$/.test(row.tag) ||
        typeof row.body !== "string" || row.body.length > NOTES_MAX + 2) throw new Error("Invalid release notes.");
    const packageId = policyFor(row.packageId).id;
    if (seen.has(packageId + " " + row.tag)) throw new Error("Duplicate release notes.");
    seen.add(packageId + " " + row.tag);
    return { packageId, tag: row.tag, body: cleanNotes(row.body) };
  });
}

/** The release's own page and the package's changelog (Releases.md, present in all three repositories). */
export const releasePage = (id: PackageId, tag: string) => "https://github.com/" + policyFor(id).repository + "/releases/tag/" + tag;
export const changelogPage = (id: PackageId) => "https://github.com/" + policyFor(id).repository + "/blob/master/Releases.md";

/** The notes of one release: its text, "empty" when the release has none, "missing" when the
 * catalogue does not carry them (an older or offline catalogue). */
export function notesFor(catalogue: Pick<Catalog, "notes"> | null, id: PackageId, tag: string):
  { state: "notes"; body: string } | { state: "empty" | "missing" } {
  const note = catalogue?.notes?.find((entry) => entry.packageId === id && entry.tag === tag);
  if (!note) return { state: "missing" };
  return note.body ? { state: "notes", body: note.body } : { state: "empty" };
}
