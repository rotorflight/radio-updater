import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserCardStore } from "../dist/app/browser-store.js";

// A folder handle that behaves like a case-insensitive card on Windows: a lookup in any casing
// succeeds and the returned handle carries the name that was asked for.
function folder(entries, sensitive = false) {
  const find = (name) => entries.filter((e) => sensitive ? e.name === name : e.name.toLowerCase() === name.toLowerCase());
  const handle = (entry, asked) => ({ kind: entry.kind, name: sensitive ? entry.name : asked,
    ...(entry.kind === "directory" ? folder(entry.children ?? [], sensitive) : {}) });
  const notFound = () => Object.assign(new Error("missing"), { name: "NotFoundError" });
  const get = (kind) => async (name) => {
    const hit = find(name);
    if (!hit.length) throw new DOMException("missing", "NotFoundError");
    if (hit[0].kind !== kind) throw new DOMException("mismatch", "TypeMismatchError");
    return handle(hit[0], name);
  };
  return {
    kind: "directory", name: "card",
    getFileHandle: get("file"), getDirectoryHandle: get("directory"),
    async *values() { for (const e of entries) yield { kind: e.kind, name: e.name }; }
  };
}

test("a folder in other casing on a case-insensitive card is found, not refused", async () => {
  const store = new BrowserCardStore(folder([{ name: "logs", kind: "directory" }, { name: "radio.cpuid", kind: "file" }]));
  assert.equal(await store.kind("LOGS"), "directory");
  assert.equal(await store.kind("RADIO.CPUID"), "file");
});

test("without an exact hit, two entries that differ only in casing are refused", async () => {
  const store = new BrowserCardStore(folder([{ name: "test.lua", kind: "file" }, { name: "TEST.lua", kind: "file" }], true));
  await assert.rejects(store.kind("Test.lua"), /Ambiguous casing/);
});

test("an exact hit does not list the folder", async () => {
  const root = folder([{ name: "logs", kind: "directory" }]);
  let listed = 0;
  const values = root.values;
  root.values = function () { listed++; return values.call(this); };
  assert.equal(await new BrowserCardStore(root).kind("LOGS"), "directory");
  assert.equal(listed, 0);
});
