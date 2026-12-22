import assert from "node:assert/strict";
import { test } from "node:test";
import { SpaceError } from "../dist/app/store.js";
import { installPackage, pendingTransaction, resumeInstallation, spaceNeeded } from "../dist/app/transaction.js";
import { edgetxCard, localRelease, MovingCard, suiteFiles, zipFiles } from "./fixtures.mjs";

const suite = zipFiles(suiteFiles), release = localRelease("edgetx-suite", suite);

/** Chrome's answer to a write on a full card (its FILE_ERROR_NO_SPACE). */
class FullCard extends MovingCard {
  full = null;
  async write(path, bytes) {
    if (this.full?.(path)) throw new DOMException("The operation failed because it would cause the application to exceed its storage quota.", "QuotaExceededError");
    await super.write(path, bytes);
  }
}

test("a full card names the space the whole installation needs, wherever the write failed", async () => {
  for (const [where, phase] of Object.entries({ "RFUPDATE/staging/": "staging", "RFUPDATE/reserve.bin": "ready" })) {
    const card = await edgetxCard(FullCard);
    card.full = (path) => path.startsWith(where);
    const error = await installPackage(card, release, suite).catch((reason) => reason);
    assert(error instanceof SpaceError, where + ": " + error);
    assert(Number.isInteger(error.needed) && error.needed >= 1);
    const tx = await pendingTransaction(card);
    assert.equal(tx.phase, phase);
    assert.equal(error.needed, spaceNeeded(tx));
    assert.notEqual(await card.text("SCRIPTS/TOOLS/rfsuite.lua"), null, "the old version is still complete");
    const again = await resumeInstallation(card, suite).catch((reason) => reason);
    assert(again instanceof SpaceError, "a Resume says the same: " + again);
    card.full = null;
    await resumeInstallation(card, suite);
    assert.equal(await pendingTransaction(card), null);
  }
});

test("the space counts whole clusters, the entry files twice and unchanged files only as far as they may be replaced", () => {
  const file = (path, size) => ({ path, size, sha256: "0".repeat(64) });
  const tx = { release, files: [file("SCRIPTS/TOOLS/rfsuite.lua", 1), ...Array.from({ length: 62 }, (_, i) => file("SCRIPTS/RFSUITE/core/" + i, 1))] };
  assert.equal(spaceNeeded(tx), 2); // 64 clusters of 32 KiB
  tx.unchanged = tx.files.slice(1).map((record) => record.path);
  assert.equal(spaceNeeded(tx), 1);
});

test("any other failed write keeps its own error", async () => {
  const card = await edgetxCard(MovingCard), write = card.write.bind(card);
  card.write = async (path, bytes) => { if (path.startsWith("RFUPDATE/staging/")) throw new DOMException("gone", "NotFoundError"); await write(path, bytes); };
  assert.equal((await installPackage(card, release, suite).catch((reason) => reason)).name, "NotFoundError");
});
