import assert from "node:assert/strict";
import { test } from "node:test";
import { recognise } from "../dist/app/recognise.js";
import { MemoryCard, ethosCard } from "./fixtures.mjs";

test("an Ethos drive names its storage and whether it has a scripts folder", async () => {
  const sd = await recognise(await ethosCard());
  assert.equal(sd.system, "Ethos");
  assert.equal(sd.storage, "sdcard");
  assert.equal(sd.scripts, true);
  const flash = new MemoryCard();
  await flash.put("flash.cpuid", "marker");
  await flash.put("radio.bin", "x");
  await flash.put("models/model.bin", "pilot model");
  const info = await recognise(flash);
  assert.equal(info.system, "Ethos");
  assert.equal(info.storage, "flash");
  assert.equal(info.scripts, false);
});

test("EdgeTX's bootloader drive is told apart from an SD card", async () => {
  const uf2 = new MemoryCard();
  await uf2.put("INFO_UF2.TXT", "UF2 Bootloader\r\nBoard-ID: tx16s\r\n");
  await uf2.put("INDEX.HTM", "x");
  const info = await recognise(uf2);
  assert.equal(info.system, "unknown");
  assert.equal(info.firmwareDrive, true);
  const sd = new MemoryCard();
  await sd.put("RADIO/radio.yml", "board: tx16s\n");
  assert.equal((await recognise(sd)).firmwareDrive, false);
});
