// The text of a GitHub release: the version's section of Releases.md. A snapshot (test
// version) cut before the notes are collected uses the fragments under release-notes/ instead.
//
//   node tools/release-notes.mjs --tag release/X.Y.Z|snapshot/X.Y.Z > notes.md
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export function releaseNotes({ version, candidate, releases, fragments }) {
  const lines = releases.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "## " + version);
  if (start >= 0) {
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => /^##?\s/.test(line));
    const body = (end >= 0 ? rest.slice(0, end) : rest).join("\n").trim();
    if (body) return body + "\n";
  }
  if (!candidate) throw new Error(`Releases.md has no section "## ${version}".`);
  const collected = fragments.map((text) => text.trim()).filter(Boolean);
  if (!collected.length) throw new Error(`There are no release notes for ${version}.`);
  return collected.join("\n") + "\n";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const tag = args[args.indexOf("--tag") + 1] ?? "";
  const match = /^(release|snapshot)\/(\d+\.\d+\.\d+)$/.exec(tag);
  if (!match) throw new Error("Usage: node tools/release-notes.mjs --tag release/X.Y.Z|snapshot/X.Y.Z");
  const file = path.join(root, "Releases.md");
  const folder = path.join(root, "release-notes");
  const fragments = existsSync(folder)
    ? readdirSync(folder).filter((name) => /\.(feature|fix|build)\.md$/.test(name)).sort().map((name) => readFileSync(path.join(folder, name), "utf8"))
    : [];
  process.stdout.write(releaseNotes({ version: match[2], candidate: match[1] === "snapshot", releases: existsSync(file) ? readFileSync(file, "utf8") : "", fragments }));
}
