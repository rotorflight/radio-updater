import { arrayBuffer, decoder } from "./hash.js";
import { checkUniquePaths, validPath } from "./paths.js";

export const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 20_000;

interface ZipEntry {
  name: string;
  size: number;
  data(): Promise<Uint8Array>;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ 0xffffffff) >>> 0;
}

async function inflate(raw: Uint8Array, size: number): Promise<Uint8Array> {
  const stream = new Blob([arrayBuffer(raw)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const out = new Uint8Array(size);
  let length = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      if (length + item.value.length > size) throw new Error("ZIP entry expands beyond its recorded size.");
      out.set(item.value, length);
      length += item.value.length;
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  if (length !== size) throw new Error("ZIP entry has an incorrect expanded size.");
  return out;
}

export function readZip(bytes: Uint8Array): ZipEntry[] {
  if (bytes.length < 22 || bytes.length > MAX_ARCHIVE_BYTES) throw new Error("Unsupported archive size.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  let end = bytes.length - 22;
  const min = Math.max(0, end - 65535);
  while (end >= min && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  if (end < min || u16(end + 4) !== 0 || u16(end + 6) !== 0) throw new Error("Invalid or multi-volume ZIP.");
  const count = u16(end + 10);
  const central = u32(end + 16);
  if (!count || count > MAX_FILES || u16(end + 8) !== count || central + u32(end + 12) !== end) {
    throw new Error("Unsupported ZIP directory.");
  }
  let at = central;
  let total = 0;
  const entries: ZipEntry[] = [];
  const directories: string[] = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || u32(at) !== 0x02014b50) throw new Error("Broken ZIP directory.");
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const checksum = u32(at + 16);
    const packed = u32(at + 20);
    const size = u32(at + 24);
    const nameLen = u16(at + 28);
    const next = at + 46 + nameLen + u16(at + 30) + u16(at + 32);
    const local = u32(at + 42);
    const mode = (u32(at + 38) >>> 16) & 0xf000;
    if (next > end || (flags & 0x41) || (method !== 0 && method !== 8) ||
        mode === 0xa000 || local + 30 > central || u32(local) !== 0x04034b50) {
      throw new Error("Unsupported ZIP entry.");
    }
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    const localNameLen = u16(local + 26);
    const start = local + 30 + localNameLen + u16(local + 28);
    if (start + packed > central || u16(local + 8) !== method || u16(local + 6) !== flags ||
        decoder.decode(bytes.subarray(local + 30, local + 30 + localNameLen)) !== name) {
      throw new Error("Inconsistent ZIP entry: " + name);
    }
    at = next;
    if (name.endsWith("/")) {
      directories.push(validPath(name.slice(0, -1)));
      if (size !== 0) throw new Error("ZIP directory contains data.");
      continue;
    }
    validPath(name);
    total += size;
    if (total > MAX_UNPACKED_BYTES || (method === 0 && packed !== size)) throw new Error("Unsupported ZIP file size.");
    entries.push({
      name, size,
      async data() {
        const raw = bytes.subarray(start, start + packed);
        const result = method === 0 ? raw.slice() : await inflate(raw, size);
        if (result.length !== size || crc32(result) !== checksum) throw new Error("ZIP checksum mismatch: " + name);
        return result;
      }
    });
  }
  if (at !== end || entries.length === 0) throw new Error("Incomplete ZIP directory.");
  checkUniquePaths(entries.map((entry) => entry.name));
  const names = new Set(entries.map((entry) => entry.name.toLowerCase()));
  for (const directory of directories) {
    if (names.has(directory.toLowerCase())) throw new Error("ZIP file/directory collision: " + directory);
  }
  return entries;
}
