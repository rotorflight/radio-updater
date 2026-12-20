import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { BrowserCardStore } from "../dist/app/browser-store.js";
import { setSlowThresholds, setTraceSink, setVerbose, traced } from "../dist/app/trace.js";

const lines = [];
afterEach(() => { lines.length = 0; setTraceSink(null); setVerbose(false); setSlowThresholds(5_000, 10_000); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a step that does not return is named while it is still running", async () => {
  // The step ends only once it has been named twice, so a slow event loop cannot make this flaky.
  let release;
  const work = new Promise((resolve) => { release = resolve; });
  const fallback = setTimeout(() => release(), 5_000);
  setTraceSink((line) => { lines.push(line); if (lines.filter((l) => l.startsWith("Still waiting: read RADIO/radio.yml")).length >= 2) release(); });
  setSlowThresholds(20, 30);
  await traced("read RADIO/radio.yml", () => work);
  clearTimeout(fallback);
  const waiting = lines.filter((line) => line.startsWith("Still waiting: read RADIO/radio.yml"));
  assert.ok(waiting.length >= 2, lines.join("\n"));
});

test("a quick step writes nothing unless the debug log is on", async () => {
  setTraceSink((line) => lines.push(line));
  await traced("open file SCRIPTS", async () => 1);
  assert.deepEqual(lines, []);
  setVerbose(true);
  await traced("open file SCRIPTS", async () => 1);
  assert.match(lines[0], /^open file SCRIPTS \| \d+ ms$/);
});

test("a failed step keeps its error and names it in the debug log", async () => {
  setTraceSink((line) => lines.push(line)); setVerbose(true);
  await assert.rejects(traced("open file x", async () => { throw new DOMException("gone", "NotFoundError"); }), { name: "NotFoundError" });
  assert.match(lines[0], /^open file x \| not there after \d+ ms$/);
  await assert.rejects(traced("write x", async () => { throw new DOMException("denied", "NotAllowedError"); }), { name: "NotAllowedError" });
  assert.match(lines[1], /failed after \d+ ms: NotAllowedError/);
});

// A card folder whose answers to one name never come back, as a stalled storage access would.
class Folder {
  constructor(stall) { this.kind = "directory"; this.name = "card"; this.stall = stall; }
  async getFileHandle(name) {
    if (name === this.stall) await new Promise(() => {});
    throw new DOMException("missing", "NotFoundError");
  }
  async getDirectoryHandle() { throw new DOMException("missing", "NotFoundError"); }
  async *values() {}
}

test("the card store names the path it is waiting on", async () => {
  setTraceSink((line) => lines.push(line)); setSlowThresholds(20, 1_000);
  assert.equal(await new BrowserCardStore(new Folder("none")).kind("sdcard.cpuid"), null);
  void new BrowserCardStore(new Folder("sdcard.cpuid")).kind("sdcard.cpuid");
  await sleep(60);
  assert.ok(lines.some((line) => line.startsWith("Still waiting: open file sdcard.cpuid")), lines.join("\n"));
});
