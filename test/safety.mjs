import assert from "node:assert/strict";
import { test } from "node:test";
import { installPackage, pendingTransaction } from "../dist/app/transaction.js";
import { zipFiles, localRelease, suiteFiles, edgetxCard } from "./fixtures.mjs";

const suite = zipFiles(suiteFiles), suiteRelease = localRelease("edgetx-suite", suite);

for (const [name, conflict] of [
  ["a file where a directory must go", "TEMPLATES/5.Rotorflight"],
  ["a directory where a file must go", "SOUNDS/rf/beep.wav/pilot.txt"]
]) test("preflight refuses " + name + " before entry files are removed", async () => {
  const card = await edgetxCard();
  await card.put(conflict, "pilot data");
  await assert.rejects(installPackage(card, suiteRelease, suite), /blocks/);
  assert.equal((await pendingTransaction(card)).phase, "ready");
  assert((await card.text("SCRIPTS/TOOLS/rfsuite.lua")).includes("rfsuite-core"));
  assert.equal(await card.text(conflict), "pilot data");
});

test("a file where the new layout needs a directory is replaced when it is pruned anyway", async () => {
  const card = await edgetxCard();
  await card.put("SCRIPTS/RFSUITE/core/lib", "old file");
  await installPackage(card, suiteRelease, suite);
  assert.equal(await card.text("SCRIPTS/RFSUITE/core/lib/feature.lua"), "new code");
});

test("an orphan scratch folder without a transaction record does not block the next start", async () => {
  const card = await edgetxCard();
  await card.put("RFUPDATE/native-writes/tmp1234", "partial journal");
  assert.equal(await pendingTransaction(card), null);
  await installPackage(card, suiteRelease, suite);
  assert.equal(await card.kind("RFUPDATE"), null);
});
