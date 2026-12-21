import assert from "node:assert/strict";
import { test } from "node:test";
import { installPackage, pendingTransaction, resumeInstallation } from "../dist/app/transaction.js";
import { Cancelled } from "../dist/app/store.js";
import { edgetxCard, localRelease, MovingCard, suiteFiles, zipFiles } from "./fixtures.mjs";

// The Cancel button: the action stops after the current file or step. Before the journal is written
// nothing is left on the card; after it, the journal stays and Resume finishes the installation.
const suite = zipFiles(suiteFiles), release = localRelease("edgetx-suite", suite);

/** A listener that presses Cancel when `when(progress)` first holds; returns the phases seen after. */
function cancelWhen(when) {
  const controller = new AbortController();
  const after = [];
  const listener = (progress) => {
    if (controller.signal.aborted) after.push(progress.phase + " " + progress.done);
    else if (when(progress)) controller.abort();
  };
  return { listener, signal: controller.signal, after };
}

test("cancelled while the card is checked: nothing is read further and nothing is written", async () => {
  const card = await edgetxCard(MovingCard);
  const controller = new AbortController(); controller.abort();
  const error = await installPackage(card, release, suite, () => {}, { signal: controller.signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.phase, "Checking the card");
  assert.equal(error.written, false);
  assert.deepEqual(card.operations, []);
});

test("cancelled while comparing with the card, before staging: nothing is left on the card", async () => {
  const card = await edgetxCard(MovingCard);
  const { listener, signal } = cancelWhen((progress) => progress.phase === "Comparing with the card" && progress.done === 2);
  const error = await installPackage(card, release, suite, listener, { signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.phase, "Comparing with the card");
  assert.equal(error.written, false);
  assert.deepEqual(card.operations, []);
  assert.equal(await card.kind("RFUPDATE"), null);
});

test("cancelled during staging: it stops after the current file, the journal stays and Resume finishes", async () => {
  const card = await edgetxCard(MovingCard);
  const { listener, signal, after } = cancelWhen((progress) => progress.phase === "Staging package" && progress.done === 2);
  const error = await installPackage(card, release, suite, listener, { signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.phase, "Staging package");
  assert.equal(error.written, true);
  // The other workers finish the file they hold; no new phase starts.
  assert(after.every((line) => line.startsWith("Staging package")), after.join());
  const staged = card.operations.filter(([op, path]) => op === "write" && path.startsWith("RFUPDATE/staging/")).length;
  assert(staged >= 2 && staged < Object.keys(suiteFiles).length, "staged " + staged);
  assert.equal((await pendingTransaction(card)).phase, "staging");
  await resumeInstallation(card, suite);
  assert.equal(await card.text("SCRIPTS/RFSUITE/core/lib/feature.lua"), "new code");
  assert.equal(await card.kind("RFUPDATE"), null);
});

test("cancelled while applying: the journal says applying and Resume finishes without the ZIP", async () => {
  const card = await edgetxCard(MovingCard);
  const { listener, signal } = cancelWhen((progress) => progress.phase === "Installing code and resources" && progress.done === 1);
  const error = await installPackage(card, release, suite, listener, { signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.phase, "Installing code and resources");
  assert.equal(error.written, true);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  await resumeInstallation(card);
  assert.equal(await card.text("SCRIPTS/RFSUITE/core/lib/feature.lua"), "new code");
  assert.equal(await card.text("SCRIPTS/TOOLS/rfsuite.lua"), suiteFiles["SCRIPTS/TOOLS/rfsuite.lua"]);
  assert.equal(await card.text("SCRIPTS/RFSUITE/user/preferences.ini"), "new layout user data");
  assert.equal(await pendingTransaction(card), null);
});

test("Cancel pressed as the last step ends does not call a finished installation unfinished", async () => {
  const card = await edgetxCard(MovingCard);
  const controller = new AbortController();
  await installPackage(card, release, suite, (progress) => { if (progress.phase === "Installation complete") controller.abort(); }, { signal: controller.signal });
  assert.equal(await pendingTransaction(card), null);
});

test("a resume can be cancelled too and resumed again", async () => {
  const card = await edgetxCard(MovingCard);
  const first = cancelWhen((progress) => progress.phase === "Installing code and resources" && progress.done === 1);
  await assert.rejects(installPackage(card, release, suite, first.listener, { signal: first.signal }), Cancelled);
  const second = cancelWhen((progress) => progress.phase === "Verifying staging" && progress.done === 1);
  const error = await resumeInstallation(card, undefined, second.listener, undefined, { signal: second.signal }).catch((reason) => reason);
  assert(error instanceof Cancelled);
  assert.equal(error.written, true);
  assert.equal((await pendingTransaction(card)).phase, "applying");
  await resumeInstallation(card);
  assert.equal(await card.text("SCRIPTS/RFSUITE/core/lib/feature.lua"), "new code");
});
