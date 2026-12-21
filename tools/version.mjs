// The updater's version: one source (package.json), one label for what was built.
//
//   node tools/version.mjs [--json]        print the label (or everything the build records)
//   node tools/version.mjs --check [--tag release/X.Y.Z | snapshot/X.Y.Z]
//                                          fail when anything names a different version
//
// The label is the plain version on a release tag build, `version-snapshot` on a snapshot
// (test) tag build and `version+commit` on every other build, so a report always names
// exactly what was used. The desktop files (archive and program) are named after `fileLabel`:
// the label, with the short commit added on a snapshot (`version-snapshot-commit`), since two
// snapshots of one version are different builds.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TAG = /^(release|snapshot)\/((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;

const json = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));

function commit() {
  try {
    return execFileSync("git", ["rev-parse", "--short=7", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

/** A release tag from the argument or from the workflow that runs on one. */
export function releaseTag(argument) {
  if (argument) return argument;
  const name = process.env.GITHUB_REF_NAME ?? "";
  if (process.env.GITHUB_REF_TYPE === "tag" && (name.startsWith("release/") || name.startsWith("snapshot/"))) return name;
  return "";
}

export function problems(tag = "") {
  const found = [];
  const version = json("package.json").version;
  if (!SEMVER.test(version)) found.push(`package.json version ${version} is not MAJOR.MINOR.PATCH`);
  const lock = json("package-lock.json");
  if (lock.version !== version) found.push(`package-lock.json names ${lock.version}, package.json ${version}`);
  if (lock.packages?.[""]?.version !== version) found.push(`package-lock.json packages[""] names ${lock.packages?.[""]?.version}, package.json ${version}`);
  if (tag) {
    const match = TAG.exec(tag);
    if (!match) found.push(`tag ${tag} is not release/X.Y.Z or snapshot/X.Y.Z`);
    else if (match[2] !== version) found.push(`tag ${tag} names ${match[2]}, package.json ${version}`);
  }
  return found;
}

export function versionInfo(tag = "") {
  const version = json("package.json").version;
  const sha = commit();
  const match = TAG.exec(tag);
  const release = Boolean(match && match[2] === version);
  // A build that is not a release always carries a suffix, so it never passes for one.
  const label = !release ? `${version}+${sha || "unknown"}` : match[1] === "snapshot" ? `${version}-snapshot` : version;
  const fileLabel = release && match[1] === "snapshot" ? `${label}-${sha || "unknown"}` : label;
  return { version, commit: sha, release, label, fileLabel };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--tag");
  if (at >= 0 && (!args[at + 1] || args[at + 1].startsWith("--"))) {
    console.error("version check: --tag needs a value");
    process.exit(2);
  }
  const tag = releaseTag(at >= 0 ? args[at + 1] : "");
  if (args.includes("--check")) {
    const found = problems(tag);
    for (const line of found) console.error("version check: " + line);
    if (found.length) process.exit(1);
    console.log("version check: " + versionInfo(tag).label);
  } else if (args.includes("--json")) {
    console.log(JSON.stringify(versionInfo(tag)));
  } else {
    console.log(versionInfo(tag).label);
  }
}
