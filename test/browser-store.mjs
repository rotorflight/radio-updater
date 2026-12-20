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

// A writable folder tree whose file handles can move(), as Chromium's do. `moveFault` decides
// how a move fails: "before" rejects without renaming, "after" renames and then rejects (as a
// card that goes away after the rename took effect can make it look).
function card() {
  const state = { moveFault: null };
  const dir = (name) => ({ kind: "directory", name, entries: new Map() });
  const root = dir("card");
  const fileHandle = (parentDir, entry) => ({
    kind: "file", get name() { return entry.name; },
    async getFile() { return { size: entry.data.length, arrayBuffer: async () => entry.data.slice().buffer }; },
    async createWritable() {
      let data = new Uint8Array(0);
      return { async write(buffer) { data = new Uint8Array(buffer); }, async close() { entry.data = data; }, async abort() {} };
    },
    async move(target, name) {
      if (state.moveFault === "before") throw new DOMException("refused", "NotAllowedError");
      if (parentDir.entries.get(entry.name.toLowerCase()) !== entry) throw new DOMException("gone", "NotFoundError");
      parentDir.entries.delete(entry.name.toLowerCase());
      entry.name = name;
      target.raw.entries.set(name.toLowerCase(), entry);
      parentDir = target.raw;
      if (state.moveFault === "after") throw new DOMException("the card went away", "InvalidStateError");
    }
  });
  const handle = (raw) => ({
    kind: "directory", name: raw.name, raw,
    async getFileHandle(name, options = {}) {
      let entry = raw.entries.get(name.toLowerCase());
      if (!entry && options.create) raw.entries.set(name.toLowerCase(), entry = { kind: "file", name, data: new Uint8Array(0) });
      if (!entry) throw new DOMException("missing", "NotFoundError");
      if (entry.kind !== "file") throw new DOMException("mismatch", "TypeMismatchError");
      return fileHandle(raw, entry);
    },
    async getDirectoryHandle(name, options = {}) {
      let entry = raw.entries.get(name.toLowerCase());
      if (!entry && options.create) raw.entries.set(name.toLowerCase(), entry = dir(name));
      if (!entry) throw new DOMException("missing", "NotFoundError");
      if (entry.kind !== "directory") throw new DOMException("mismatch", "TypeMismatchError");
      return handle(entry);
    },
    async removeEntry(name) { raw.entries.delete(name.toLowerCase()); },
    async *values() { for (const entry of raw.entries.values()) yield entry.kind === "file" ? fileHandle(raw, entry) : handle(entry); }
  });
  return { root: handle(root), state };
}
const bytes = (text) => new TextEncoder().encode(text);
const text = async (store, path) => { const data = await store.read(path); return data && new TextDecoder().decode(data); };

test("move() renames a file into place and replaces the file there", async () => {
  const { root } = card();
  const store = new BrowserCardStore(root);
  await store.write("RFUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
  await store.write("SCRIPTS/a.lua", bytes("old"));
  await store.move("RFUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua");
  assert.equal(await text(store, "SCRIPTS/a.lua"), "new");
  assert.equal(await store.kind("RFUPDATE/staging/SCRIPTS/a.lua"), null);
});

test("a move that took effect before it failed does not remove the moved file", async () => {
  const { root, state } = card();
  const store = new BrowserCardStore(root);
  await store.write("RFUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
  await store.write("SCRIPTS/a.lua", bytes("old"));
  state.moveFault = "after";
  await store.move("RFUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua").catch(() => {});
  assert.equal(await text(store, "SCRIPTS/a.lua"), "new", "the only copy is kept");
});

test("a move that did not take place keeps the staged copy", async () => {
  const { root, state } = card();
  const store = new BrowserCardStore(root);
  await store.write("RFUPDATE/staging/SCRIPTS/a.lua", bytes("new"));
  await store.write("SCRIPTS/a.lua", bytes("old"));
  state.moveFault = "before";
  await assert.rejects(store.move("RFUPDATE/staging/SCRIPTS/a.lua", "SCRIPTS/a.lua"));
  assert.equal(await text(store, "RFUPDATE/staging/SCRIPTS/a.lua"), "new");
});
