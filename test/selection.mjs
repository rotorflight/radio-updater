import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { emptyHint, installReason, preferredRelease, preselected, versionLabel, visibleReleases } from "../dist/app/selection.js";

const { cases, labels, reasons } = JSON.parse(await readFile(new URL("./selection-cases.json", import.meta.url), "utf8"));

for (const c of cases) test("selection: " + c.name, () => {
  const visible = visibleReleases(c.releases, c.includeTest);
  assert.deepEqual(visible.map((release) => release.file), c.visible);
  assert.equal(preferredRelease(visible, c.installed, undefined, c.remembered)?.file ?? null, c.preferred);
  assert.equal(emptyHint(c.releases, c.includeTest), c.hint);
});

test("selection: test versions are named in the list", () => {
  for (const l of labels) assert.equal(versionLabel(l), l.label);
});

test("selection: the reason why nothing can be installed", () => {
  for (const { reason, ...state } of reasons) assert.equal(installReason(state), reason, JSON.stringify(state));
});

test("selection: installed packages start ticked, a pilot's choice is kept", () => {
  assert.equal(preselected({ id: "x" }), true);
  assert.equal(preselected(undefined), false);
  assert.equal(preselected({ id: "x" }, false), false);
});
