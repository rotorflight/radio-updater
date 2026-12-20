import type { CardStore, Entry } from "./model.js";
import { arrayBuffer } from "./hash.js";
import { basename, key, parent, validPath } from "./paths.js";

const isMissing = (error: unknown) => error instanceof DOMException && error.name === "NotFoundError";
const isMismatch = (error: unknown) => error instanceof DOMException && error.name === "TypeMismatchError";

async function lookup(dir: FileSystemDirectoryHandle, name: string, preferred: "file" | "directory" = "file"): Promise<FileSystemHandle | null> {
  const direct = (kind: "file" | "directory") => kind === "file" ? dir.getFileHandle(name) : dir.getDirectoryHandle(name);
  let exact: FileSystemHandle | null = null;
  try { exact = await direct(preferred); }
  catch (error) {
    if (isMismatch(error)) exact = await direct(preferred === "file" ? "directory" : "file");
    else if (!isMissing(error)) throw error;
  }
  // An exact hit is used as it is. Listing the folder on every lookup to look for a second
  // entry in other casing made each file a folder scan, which on Android's storage access
  // costs seconds per file, and on a case-insensitive card the hit carries the asked-for name
  // anyway. Two case-equivalent names are still refused when there is no exact hit.
  if (exact) return exact;
  let match: FileSystemHandle | null = null;
  for await (const candidate of dir.values()) {
    if (key(candidate.name) === key(name)) {
      if (match) throw new Error("Ambiguous casing: " + name);
      match = candidate;
    }
  }
  return match;
}

export class BrowserCardStore implements CardStore {
  readonly label: string;
  constructor(private readonly root: FileSystemDirectoryHandle) { this.label = root.name; }

  private async directory(path: string, create = false): Promise<FileSystemDirectoryHandle | null> {
    validPath(path, true);
    let current = this.root;
    if (!path) return current;
    for (const part of path.split("/")) {
      const found = await lookup(current, part, "directory");
      if (!found && !create) return null;
      if (found && found.kind !== "directory") throw new Error("A file blocks a directory: " + path);
      current = found as FileSystemDirectoryHandle ?? await current.getDirectoryHandle(part, { create: true });
    }
    return current;
  }

  private async handle(path: string): Promise<FileSystemHandle | null> {
    validPath(path);
    const dir = await this.directory(parent(path));
    return dir ? lookup(dir, basename(path)) : null;
  }

  async kind(path: string): Promise<Entry["kind"] | null> {
    return path === "" ? "directory" : (await this.handle(path))?.kind ?? null;
  }

  async list(path: string): Promise<Entry[]> {
    const dir = await this.directory(path);
    if (!dir) return [];
    const result: Entry[] = [];
    for await (const entry of dir.values()) result.push({ name: entry.name, kind: entry.kind });
    return result;
  }

  async read(path: string): Promise<Uint8Array | null> {
    const handle = await this.handle(path);
    if (!handle) return null;
    if (handle.kind !== "file") throw new Error("Expected a file: " + path);
    const file = await (handle as FileSystemFileHandle).getFile();
    if (file.size > 256 * 1024 * 1024) throw new Error("Unsupported file read: " + path);
    return new Uint8Array(await file.arrayBuffer());
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    validPath(path);
    const dir = (await this.directory(parent(path), true))!;
    const existing = await lookup(dir, basename(path));
    if (existing && existing.kind !== "file") throw new Error("A directory blocks a file: " + path);
    const handle = (existing as FileSystemFileHandle | null) ?? await dir.getFileHandle(basename(path), { create: true });
    try {
      const output = await handle.createWritable();
      try { await output.write(arrayBuffer(bytes)); await output.close(); }
      catch (error) { await output.abort().catch(() => {}); throw error; }
    } catch (error) {
      // getFileHandle({ create }) made an empty file; a failed first write must not leave it behind.
      if (!existing) await dir.removeEntry(handle.name).catch(() => {});
      throw error;
    }
  }

  async remove(path: string, recursive = false): Promise<void> {
    validPath(path);
    const dir = await this.directory(parent(path));
    const handle = dir && await lookup(dir, basename(path));
    if (!dir || !handle) return;
    // A folder is emptied entry by entry and then removed on its own: on Android, Chrome's
    // removeEntry with { recursive: true } through the system's storage access was seen not to
    // return for a folder whose files were already gone.
    if (recursive && handle.kind === "directory") {
      for (const entry of await this.list(path)) await this.remove(path + "/" + entry.name, true);
    }
    await dir.removeEntry(handle.name);
  }
}
