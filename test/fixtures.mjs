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
