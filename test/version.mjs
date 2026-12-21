import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { problems, releaseTag, versionInfo } from "../tools/version.mjs";
import { releaseNotes } from "../tools/release-notes.mjs";

const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;

test("package.json and package-lock.json name the same version", () => {
  assert.deepEqual(problems(), []);
});

test("a release tag must name the package version", () => {
  assert.deepEqual(problems("release/" + version), []);
  assert.deepEqual(problems("snapshot/" + version), []);
  assert.match(problems("release/9.9.9").join(), /names 9\.9\.9/);
  assert.match(problems("snapshot/9.9.9").join(), /names 9\.9\.9/);
  assert.match(problems("release/" + version + "-rc.1").join(), /is not release/);
  assert.match(problems("v" + version).join(), /is not release/);
});

test("the label is the version on a release, version-snapshot on a snapshot and version+commit otherwise", () => {
  assert.equal(versionInfo("release/" + version).label, version);
  assert.equal(versionInfo("snapshot/" + version).label, version + "-snapshot");
  assert.match(versionInfo().label, new RegExp("^" + version.replaceAll(".", "\\.") + "\\+([0-9a-f]{7}|unknown)$"));
});

test("the desktop files carry the version, a snapshot's also its commit", () => {
  const release = versionInfo("release/" + version), snapshot = versionInfo("snapshot/" + version), other = versionInfo();
  assert.equal(release.fileLabel, version);
  assert.match(snapshot.fileLabel, new RegExp("^" + version.replaceAll(".", "\\.") + "-snapshot-([0-9a-f]{7}|unknown)$"));
  assert.equal(snapshot.fileLabel, snapshot.label + "-" + (snapshot.commit || "unknown"), "the footer label stays version-snapshot");
  assert.equal(other.fileLabel, other.label);
});

test("the built page and the desktop app carry the label", async () => {
  const built = JSON.parse(await readFile(new URL("../dist/version.json", import.meta.url), "utf8"));
  assert.equal(built.version, version);
  assert.deepEqual(built, versionInfo(releaseTag()), "dist/version.json is from this commit and tag; run npm run build");
  const page = await readFile(new URL("../dist/index.html", import.meta.url), "utf8");
  assert.ok(page.includes(">" + built.label + "<"));
  assert.ok(!page.includes("__UPDATER_VERSION__"));
});

test("release text comes from Releases.md, or from the fragments for a snapshot", () => {
  const releases = "# Releases\n\n## 0.2.0\n\n- New thing\n\n## 0.1.0\n\n- First\n";
  assert.equal(releaseNotes({ version: "0.2.0", candidate: false, releases, fragments: [] }), "- New thing\n");
  assert.equal(releaseNotes({ version: "0.3.0", candidate: true, releases, fragments: ["- Draft one\n", "- Draft two"] }), "- Draft one\n- Draft two\n");
  assert.throws(() => releaseNotes({ version: "0.3.0", candidate: false, releases, fragments: ["- Draft"] }), /no section/);
  assert.throws(() => releaseNotes({ version: "0.3.0", candidate: true, releases: "", fragments: [] }), /no release notes/);
});
