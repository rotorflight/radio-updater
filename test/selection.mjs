import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { emptyHint, installReason, preferredRelease, standing, ticked, versionLabel, visibleReleases } from "../dist/app/selection.js";
import { suiteVersion } from "../dist/app/recognise.js";

const { cases, labels, reasons, suiteVersions, ticks } = JSON.parse(await readFile(new URL("./selection-cases.json", import.meta.url), "utf8"));

for (const c of cases) test("selection: " + c.name, () => {
  const visible = visibleReleases(c.releases, c.includeTest);
  assert.deepEqual(visible.map((release) => release.file), c.visible);
  assert.equal(preferredRelease(visible, c.installed, c.picked, c.remembered)?.file ?? null, c.preferred);
  const { state, target, elsewhere, test: newerTest } = standing(visible, c.installed);
  assert.deepEqual({ state, version: target?.version ?? null, elsewhere: elsewhere?.version ?? null, test: newerTest?.version ?? null }, c.standing);
  assert.equal(emptyHint(c.releases, c.includeTest), c.hint);
});

test("the version of the EdgeTX suite has an optional fourth number and an optional candidate", () => {
  for (const { text, version } of suiteVersions) assert.equal(suiteVersion(text), version, JSON.stringify(text));
});

test("selection: test versions are named in the list", () => {
  for (const l of labels) assert.equal(versionLabel(l), l.label);
});

test("selection: the reason why nothing can be installed", () => {
  for (const { reason, ...state } of reasons) assert.equal(installReason(state), reason, JSON.stringify(state));
});

test("selection: installed packages start ticked, unless that could be a step back; a tick by hand holds for what it was given for", () => {
  for (const c of ticks) assert.deepEqual(ticked(c.installed, c.state, c.shown, c.tick), { ticked: c.ticked, kept: c.kept }, JSON.stringify(c));
});
