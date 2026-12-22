import assert from "node:assert/strict";
import { test } from "node:test";
import { mayBeCardFault } from "../dist/app/card-fault.js";
import { readOwnZip } from "../dist/app/hash.js";
import { SourceMissing } from "../dist/app/transaction.js";

test("a failed read-back or a refused file call points to the card, anything else does not", () => {
  assert(mayBeCardFault(new Error("File verification failed: SCRIPTS/RF2/rf2.lua")));
  assert(mayBeCardFault(new DOMException("The requested file could not be read", "NotReadableError")));
  assert(mayBeCardFault(new DOMException("An operation that depends on state", "InvalidStateError")));
  assert(!mayBeCardFault(new SourceMissing("File verification failed: RFUPDATE/staging/a")));
  assert(!mayBeCardFault(new DOMException("full", "QuotaExceededError")));
  assert(!mayBeCardFault(new Error("Select the root of a EdgeTX radio card.")));
});

test("a ZIP the computer cannot read says nothing about the card", async () => {
  const file = { async arrayBuffer() { throw new DOMException("The requested file could not be read", "NotReadableError"); } };
  await assert.rejects(readOwnZip(file), (error) => error.message === "The requested file could not be read" && !mayBeCardFault(error));
});
