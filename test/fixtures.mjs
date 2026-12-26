import { createHash } from "node:crypto";

const encoder = new TextEncoder();
const table = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ table[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

// A deterministic fixture builder. The app reads real release ZIPs as well.
export function zipFiles(files) {
  const local = [], central = [];
  let offset = 0, centralSize = 0;
  for (const [name, content] of Object.entries(files)) {
    const path = Buffer.from(name), bytes = Buffer.from(content);
    const header = Buffer.alloc(30), directory = Buffer.alloc(46), crc = crc32(bytes);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
    header.writeUInt32LE(crc, 14); header.writeUInt32LE(bytes.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(path.length, 26);
    directory.writeUInt32LE(0x02014b50); directory.writeUInt16LE(20, 4); directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(0x800, 8); directory.writeUInt32LE(crc, 16); directory.writeUInt32LE(bytes.length, 20);
    directory.writeUInt32LE(bytes.length, 24); directory.writeUInt16LE(path.length, 28); directory.writeUInt32LE(offset, 42);
    local.push(header, path, bytes);
    central.push(directory, path);
    offset += header.length + path.length + bytes.length;
    centralSize += directory.length + path.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Uint8Array.from(Buffer.concat([...local, ...central, end]));
}

export function localRelease(packageId, bytes, version = "1.0.0", language = packageId === "lua-scripts" ? "all" : "en") {
  return { packageId, tag: "local", version, language, channel: "local", asset: "fixture.zip", file: "",
    size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export class MemoryCard {
  label = "Test card";
  files = new Map();
  folders = new Map([["", ""]]);
  fault = null;
  operations = [];
  async kind(path) {
    const lower = path.toLowerCase();
    return this.files.has(lower) ? "file" : this.folders.has(lower) ? "directory" : null;
  }
  async list(path) {
    if (await this.kind(path) === "file") throw new Error("Not a directory.");
    const prefix = path ? path.toLowerCase() + "/" : "";
    const children = [];
    for (const [id, name] of this.folders) {
      if (id.startsWith(prefix) && id.length > prefix.length && !id.slice(prefix.length).includes("/")) {
        children.push({ name: name.split("/").at(-1), kind: "directory" });
      }
    }
    for (const [id, item] of this.files) {
      if (id.startsWith(prefix) && !id.slice(prefix.length).includes("/")) children.push({ name: item.path.split("/").at(-1), kind: "file" });
    }
    return children;
  }
  async read(path) {
    if (await this.kind(path) === "directory") throw new Error("Not a file.");
    return this.files.get(path.toLowerCase())?.bytes.slice() ?? null;
  }
  async size(path) { return this.files.get(path.toLowerCase())?.bytes.length ?? null; }
  async write(path, bytes) {
    await this.fault?.("write", path, bytes);
    this.operations.push(["write", path]);
    if (await this.kind(path) === "directory") throw new Error("Directory collision.");
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const directory = parts.slice(0, i).join("/");
      if (await this.kind(directory) === "file") throw new Error("File collision.");
      this.folders.set(directory.toLowerCase(), directory);
    }
    this.files.set(path.toLowerCase(), { path, bytes: Uint8Array.from(bytes) });
  }
  async remove(path, recursive = false) {
    await this.fault?.("remove", path);
    this.operations.push(["remove", path]);
    const lower = path.toLowerCase();
    if (this.files.delete(lower)) return;
    if (!this.folders.has(lower)) return;
    if (!recursive && (await this.list(path)).length) throw new Error("Directory is not empty.");
    this.folders.delete(lower);
    if (recursive) {
      for (const name of this.files.keys()) if (name.startsWith(lower + "/")) this.files.delete(name);
      for (const name of this.folders.keys()) if (name.startsWith(lower + "/")) this.folders.delete(name);
    }
  }
  async text(path) { const data = await this.read(path); return data && new TextDecoder().decode(data); }
  async put(path, content) { await this.write(path, encoder.encode(content)); }
}

// A card that can rename a file into place, as Chromium's FileSystemHandle.move() does.
export class MovingCard extends MemoryCard {
  probed = null; // the size of the last space probe (RFUPDATE/reserve.bin)
  async write(path, bytes) {
    if (path === "RFUPDATE/reserve.bin") this.probed = bytes.length;
    return super.write(path, bytes);
  }
  async move(from, to) {
    await this.fault?.("move", to);
    this.operations.push(["move", to]);
    const item = this.files.get(from.toLowerCase());
    if (!item) throw new Error("Missing file to move: " + from);
    if (await this.kind(to) === "directory") throw new Error("Directory collision.");
    const existing = this.files.get(to.toLowerCase());
    const parts = to.split("/");
    for (let i = 1; i < parts.length; i++) {
      const directory = parts.slice(0, i).join("/");
      if (await this.kind(directory) === "file") throw new Error("File collision.");
      if (!this.folders.has(directory.toLowerCase())) this.folders.set(directory.toLowerCase(), directory);
    }
    this.files.delete(from.toLowerCase());
    this.files.set(to.toLowerCase(), { path: existing?.path ?? to, bytes: item.bytes });
  }
}

export const suiteFiles = {
  "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 1\nM.MINOR = 0\nM.PATCH = 0\n",
  "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "en"',
  "SCRIPTS/RFSUITE/core/lib/feature.lua": "new code",
  "SCRIPTS/RFSUITE/user/preferences.ini": "package defaults",
  "SCRIPTS/TOOLS/rfsuite.lua": 'loadScript("/SCRIPTS/RFSUITE/core/lib/feature.lua")',
  "SCRIPTS/FUNCTIONS/rfsbg.lua": "new service",
  "WIDGETS/rfsuite/main.lua": "new widget",
  "SOUNDS/rf/beep.wav": "new sound",
  "TEMPLATES/5.Rotorflight/Rotorflight.lua": "new template"
};
export const luaFiles = {
  "SCRIPTS/TOOLS/rf2.lua": "new tool",
  "SCRIPTS/RF2/rf2.lua": 'luaVersion = "1.0.0"',
  "SCRIPTS/RF2/settings.lua": "package defaults",
  "SCRIPTS/RF2/MSP/test.lua": "new code",
  "SCRIPTS/FUNCTIONS/rf2bg.lua": "new background",
  "WIDGETS/RfStats/main.lua": "new widget",
  "WIDGETS/RfTool/main.lua": "new tool widget"
};
export const ethosFiles = {
  "ethos_lua_manifest.json": JSON.stringify({ manifestVersion: 1, key: "org.rotorflight.ethos-suite", folder: "rfsuite", files: ["**"] }),
  "main.lua": 'local version = {major = 1, minor = 0, revision = 0, suffix = ""}',
  "lib/code.lua": "new code",
  "audio/en/beep.wav": "new sound"
};

export async function edgetxCard(Card = MemoryCard) {
  const card = new Card();
  await card.put("RADIO/radio.yml", "board: tx16smk3\nsemver: 2.12.6\n");
  await card.put("MODELS/model.yml", "pilot model");
  await card.put("SCRIPTS/TOOLS/other.lua", "other tool");
  await card.put("SCRIPTS/TOOLS/rfsuite.lua", 'loadScript("/SCRIPTS/TOOLS/rfsuite-core/lib/feature.lua")');
  await card.put("SCRIPTS/TOOLS/rfsuite.luac", "old bytecode");
  await card.put("SCRIPTS/TOOLS/rfsuite-core/lib/version.lua", "M.MAJOR = 0\nM.MINOR = 2\nM.PATCH = 1");
  await card.put("SCRIPTS/TOOLS/rfsuite-core/lib/obsolete.lua", "old code");
  await card.put("SCRIPTS/TOOLS/rfsuite.user/preferences.ini", "old layout user data");
  await card.put("SCRIPTS/RFSUITE/user/preferences.ini", "new layout user data");
  await card.put("SCRIPTS/RF2/settings.lua", "pilot settings");
  await card.put("SCRIPTS/RF2/old.lua", "obsolete");
  await card.put("SCRIPTS/TOOLS/rf2.lua", "old tool");
  await card.put("WIDGETS/RfTool/main.luac", "old widget bytecode");
  await card.put("SOUNDS/rf/custom.wav", "custom sound");
  card.operations = [];
  return card;
}
export async function ethosCard() {
  const card = new MemoryCard();
  await card.put("sdcard.cpuid", "marker");
  await card.put("scripts/rfsuite/main.lua", "local version = {major=0, minor=9, revision=0}");
  await card.put("scripts/rfsuite/main.luac", "cached old main");
  await card.put("scripts/rfsuite/lib/obsolete.lua", "old code");
  await card.put("scripts/other/main.lua", "other script");
  await card.put("models/model.bin", "pilot model");
  card.operations = [];
  return card;
}

// The tree of a tester's EdgeTX card (a TX15 with RFSuite for EdgeTX in its current layout and the
// Lua Scripts): 17 entries at the root, 8 in SCRIPTS/TOOLS, and sound folders several levels deep.
export const fieldCardFiles = {
  "RADIO/radio.yml": "board: tx15\nsemver: 2.12.6\n",
  "MODELS/model00.yml": "pilot model",
  "IMAGES/logo.png": "image", "LOGS/log.csv": "log", "SCREENSHOTS/shot.png": "shot",
  "THEMES/EdgeTX/theme.yml": "theme", "CROSSFIRE/crsf.bin": "crsf", "EEPROM/eeprom.bin": "eeprom",
  "FIRMWARE/fw.bin": "fw", "BACKUP/backup.bin": "backup", "DOCS/readme.txt": "docs",
  "edgetx.sdcard.version": "v2.12", "fonts.txt": "fonts",
  "SCRIPTS/TOOLS/rfsuite.lua": 'chunk = loadScript("/SCRIPTS/RFSUITE/core/main.lua")',
  "SCRIPTS/TOOLS/rf2.lua": "rf2 tool",
  "SCRIPTS/TOOLS/other1.lua": "tool", "SCRIPTS/TOOLS/other2.lua": "tool", "SCRIPTS/TOOLS/other3.lua": "tool",
  "SCRIPTS/TOOLS/other4.lua": "tool", "SCRIPTS/TOOLS/other5.lua": "tool", "SCRIPTS/TOOLS/other6.lua": "tool",
  "SCRIPTS/RFSUITE/core/lib/version.lua": "M.MAJOR = 0\nM.MINOR = 3\nM.PATCH = 1\n",
  "SCRIPTS/RFSUITE/core/lib/system_locale.lua": 'local BAKED = "en"',
  "SCRIPTS/RFSUITE/core/build.txt": "059fe7cd\n",
  "SCRIPTS/RFSUITE/core/main.lua": "main",
  "SCRIPTS/RF2/rf2.lua": 'luaVersion = "2.3.0"',
  "SCRIPTS/FUNCTIONS/rfsbg.lua": "bg", "SCRIPTS/MIXES/mix.lua": "mix", "SCRIPTS/TELEMETRY/telem.lua": "telem",
  "SCRIPTS/WIZARD/wizard.lua": "wizard",
  "WIDGETS/rfsuite/app.lua": "widget", "WIDGETS/rfsuitesvc/app.lua": "service",
  "TEMPLATES/5.Rotorflight/Rotorflight.yml": "template", "TEMPLATES/5.Rotorflight/Rotorflight.txt": "template",
  "TEMPLATES/5.Rotorflight/Rotorflight.lua": "template", "TEMPLATES/5.Rotorflight/about.txt": "about",
  "SOUNDS/rf/multibeep.wav": "beep", "SOUNDS/rf/warn.wav": "warn", "SOUNDS/rf/beep.wav": "beep",
  "SOUNDS/rf/en/stat/alerts/telemetrylost.wav": "alert", "SOUNDS/rf/en/stat/alerts/current.wav": "alert",
  "SOUNDS/rf/en/stat/alerts/notfull.wav": "alert", "SOUNDS/rf/en/stat/alerts/esc.wav": "alert",
  "SOUNDS/en/system/hello.wav": "hello"
};
export const fieldEthosFiles = {
  "sdcard.cpuid": "marker", "radio.bin": "radio",
  "scripts/rfsuite/main.lua": 'local version = {major = 2, minor = 3, revision = 0, suffix = ""}',
  "scripts/rfsuite/audio/en/beep.wav": "beep", "scripts/rfsuite/lib/code.lua": "code",
  "scripts/other/main.lua": "other", "models/model.bin": "model", "bitmaps/logo.bmp": "logo", "audio/en/beep.wav": "beep"
};

/** A card that counts the calls an updater makes to it (kind, list, read, size), not the calls the
 * fake card makes to itself; it writes, removes and moves as a MovingCard does. */
export class CountingCard {
  card = new MovingCard();
  label = "Test card";
  calls = { kind: 0, list: 0, read: 0, size: 0 };
  get operations() { return this.card.operations; }
  set operations(value) { this.card.operations = value; }
  async kind(path) { this.calls.kind++; return this.card.kind(path); }
  async list(path) { this.calls.list++; return this.card.list(path); }
  async read(path) { this.calls.read++; return this.card.read(path); }
  async size(path) { this.calls.size++; return (await this.card.read(path))?.length ?? null; }
  async write(path, bytes) { return this.card.write(path, bytes); }
  async remove(path, recursive) { return this.card.remove(path, recursive); }
  async move(from, to) { return this.card.move(from, to); }
  async put(path, content) { return this.card.put(path, content); }
  async text(path) { return this.card.text(path); }
  total() { return Object.values(this.calls).reduce((sum, count) => sum + count, 0); }
  reset() { for (const name of Object.keys(this.calls)) this.calls[name] = 0; }
}
export async function countingCard(files) {
  const card = new CountingCard();
  for (const [path, content] of Object.entries(files)) await card.put(path, content);
  card.operations = []; card.reset();
  return card;
}

/** A File System Access folder tree, case-insensitive like a FAT card, that counts the calls Chrome
 * would answer through Android's storage access: getDirectoryHandle, getFileHandle and listings
 * (each with the kind asked for: a TypeMismatchError is counted as such). Files can move().
 *
 * `mac`: a FAT card as Chrome shows it on macOS. The system keeps a companion `._name` beside every file
 * and folder made there, removes it with `name` and takes it along when `name` is moved (xnu,
 * bsd/vfs/kpi_vfs.c); an operation on `._name` itself touches nothing else. Chrome lists companions and
 * counts them when it asks whether a folder is empty (storage/browser/file_system/native_file_util.cc).
 * "first": a listing names the companions before their files. onMac(false): the card is in another
 * computer now, where the companions are ordinary files that nothing looks after. `before` is called
 * ahead of every change of the card; it throws to cut the work short there. */
export function countingRoot(files, { sensitive = false, onRead = () => {}, mac = false, before = () => {} } = {}) {
  let follows = !!mac;
  const own = (name) => follows && !name.startsWith("._");
  const companion = (entries, name) => {
    if (own(name)) entries.set(id("._" + name), { kind: "file", name: "._" + name, data: encoder.encode("AppleDouble") });
  };
  const id = (name) => sensitive ? name : name.toLowerCase();
  const counts = { getDirectoryHandle: 0, getFileHandle: 0, values: 0, mismatch: 0 };
  const dir = (name) => ({ kind: "directory", name, entries: new Map() });
  const tree = dir("card");
  const listed = (raw) => {
    const all = [...raw.entries.values()], beside = (entry) => entry.name.startsWith("._");
    return mac === "first" ? [...all.filter(beside), ...all.filter((entry) => !beside(entry))] : all;
  };
  const fileHandle = (parentDir, entry) => ({
    kind: "file", get name() { return entry.name; },
    async getFile() { onRead(entry.name); return { size: entry.data.length, arrayBuffer: async () => entry.data.slice().buffer }; },
    async createWritable() {
      let data = new Uint8Array(0);
      return { async write(buffer) { data = new Uint8Array(buffer); }, async close() { before(); entry.data = data; }, async abort() {} };
    },
    async move(target, name) {
      if (parentDir.entries.get(id(entry.name)) !== entry) throw new DOMException("gone", "NotFoundError");
      before();
      parentDir.entries.delete(id(entry.name));
      if (own(entry.name)) {
        const beside = parentDir.entries.get(id("._" + entry.name));
        parentDir.entries.delete(id("._" + entry.name)); target.raw.entries.delete(id("._" + name));
        if (beside) { beside.name = "._" + name; target.raw.entries.set(id("._" + name), beside); }
      }
      entry.name = name; target.raw.entries.set(id(name), entry); parentDir = target.raw;
    }
  });
  // A handle of a folder that was removed answers NotFoundError to everything, as Chrome's does.
  const handle = (raw, gone = () => { if (raw.removed) throw new DOMException("folder gone", "NotFoundError"); }) => ({
    kind: "directory", name: raw.name, raw,
    async getFileHandle(name, options = {}) {
      counts.getFileHandle++; gone();
      let entry = raw.entries.get(id(name));
      if (!entry && options.create) { before(); raw.entries.set(id(name), entry = { kind: "file", name, data: new Uint8Array(0) }); companion(raw.entries, name); }
      if (!entry) throw new DOMException("missing", "NotFoundError");
      if (entry.kind !== "file") { counts.mismatch++; throw new DOMException("mismatch", "TypeMismatchError"); }
      return fileHandle(raw, entry);
    },
    async getDirectoryHandle(name, options = {}) {
      counts.getDirectoryHandle++; gone();
      let entry = raw.entries.get(id(name));
      if (!entry && options.create) { before(); raw.entries.set(id(name), entry = dir(name)); companion(raw.entries, name); }
      if (!entry) throw new DOMException("missing", "NotFoundError");
      if (entry.kind !== "directory") { counts.mismatch++; throw new DOMException("mismatch", "TypeMismatchError"); }
      return handle(entry);
    },
    async removeEntry(name) {
      gone();
      const entry = raw.entries.get(id(name));
      if (!entry) throw new DOMException("missing", "NotFoundError");
      if (entry.kind === "directory" && entry.entries.size) throw new DOMException("not empty", "InvalidModificationError");
      before();
      raw.entries.delete(id(name));
      if (own(name)) raw.entries.delete(id("._" + name));
      if (entry.kind === "directory") entry.removed = true;
    },
    async *values() { gone(); counts.values++; for (const entry of listed(raw)) yield entry.kind === "file" ? fileHandle(raw, entry) : handle(entry); }
  });
  for (const [path, content] of Object.entries(files)) {
    const parts = path.split("/");
    let current = tree;
    for (const part of parts.slice(0, -1)) {
      let next = current.entries.get(id(part));
      if (!next) current.entries.set(id(part), next = dir(part));
      current = next;
    }
    current.entries.set(id(parts.at(-1)), { kind: "file", name: parts.at(-1), data: encoder.encode(content) });
  }
  const reset = () => { for (const name of Object.keys(counts)) counts[name] = 0; };
  /** Removes a folder behind the updater's back, as another program or a card swap would. */
  const removeBehind = (path) => {
    const parts = path.split("/");
    let current = tree;
    for (const part of parts.slice(0, -1)) current = current.entries.get(id(part));
    const entry = current.entries.get(id(parts.at(-1)));
    current.entries.delete(id(parts.at(-1)));
    entry.removed = true;
  };
  /** Puts a new folder with the same entries in the place of one: what is held of the old one is gone. */
  const replaceBehind = (path) => {
    const parts = path.split("/"), name = parts.pop();
    let current = tree;
    for (const part of parts) current = current.entries.get(id(part));
    const before = current.entries.get(id(name));
    current.entries.set(id(name), { ...before, entries: new Map(before.entries) });
    before.removed = true;
  };
  return { root: handle(tree), counts, reset, removeBehind, replaceBehind, onMac: (on) => { follows = on; } };
}
