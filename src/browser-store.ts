import type { CardStore, Entry } from "./model.js";
import { arrayBuffer } from "./hash.js";
import { basename, key, parent, validPath } from "./paths.js";
import { debug, note, traced } from "./trace.js";

const isMissing = (error: unknown) => error instanceof DOMException && error.name === "NotFoundError";
const isMismatch = (error: unknown) => error instanceof DOMException && error.name === "TypeMismatchError";

async function lookup(dir: FileSystemDirectoryHandle, name: string, where: string, preferred: "file" | "directory" = "file"): Promise<FileSystemHandle | null> {
  const direct = (kind: "file" | "directory") => traced<FileSystemHandle>("open " + kind + " " + where,
    () => kind === "file" ? dir.getFileHandle(name) : dir.getDirectoryHandle(name));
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
  return traced("casing check for " + where, async () => {
    let match: FileSystemHandle | null = null;
    let count = 0;
    for await (const candidate of dir.values()) {
      count++;
      if (key(candidate.name) === key(name)) {
        if (match) throw new Error("Ambiguous casing: " + name);
        match = candidate;
      }
    }
    debug("casing check for " + where + ": " + count + " entries, " + (match ? "found as " + match.name : "not there"));
    return match;
  });
}

export class BrowserCardStore implements CardStore {
  readonly label: string;
  constructor(private readonly root: FileSystemDirectoryHandle) { this.label = root.name; }

  private async directory(path: string, create = false): Promise<FileSystemDirectoryHandle | null> {
    validPath(path, true);
    let current = this.root;
    if (!path) return current;
    let walked = "";
    for (const part of path.split("/")) {
      walked = walked ? walked + "/" + part : part;
      const found = await lookup(current, part, walked, "directory");
      if (!found && !create) return null;
      if (found && found.kind !== "directory") throw new Error("A file blocks a directory: " + path);
      current = found as FileSystemDirectoryHandle ??
        await traced("create folder " + walked, () => current.getDirectoryHandle(part, { create: true }));
    }
    return current;
  }

  private async handle(path: string): Promise<FileSystemHandle | null> {
    validPath(path);
    const dir = await this.directory(parent(path));
    return dir ? lookup(dir, basename(path), path) : null;
  }

  async kind(path: string): Promise<Entry["kind"] | null> {
    return path === "" ? "directory" : (await this.handle(path))?.kind ?? null;
  }

  async list(path: string): Promise<Entry[]> {
    const dir = await this.directory(path);
    if (!dir) return [];
    return traced("list " + (path || "card root"), async () => {
      const result: Entry[] = [];
      for await (const entry of dir.values()) result.push({ name: entry.name, kind: entry.kind });
      return result;
    });
  }

  async read(path: string): Promise<Uint8Array | null> {
    const handle = await this.handle(path);
    if (!handle) return null;
    if (handle.kind !== "file") throw new Error("Expected a file: " + path);
    const load = (fileHandle: FileSystemFileHandle) => traced("read " + path, async () => {
      const file = await fileHandle.getFile();
      if (file.size > 256 * 1024 * 1024) throw new Error("Unsupported file read: " + path);
      return new Uint8Array(await file.arrayBuffer());
    });
    try { return await load(handle as FileSystemFileHandle); }
    catch (error) {
      // Chrome refuses to read a File whose modification time changed after getFile(). On a FAT
      // card under Windows that happens to a file written a moment ago, whose time is settled
      // after it was closed. A fresh handle and File describe the file as it is now; this is
      // tried once, and only for that error.
      if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error;
      note("Read again, the file changed after it was opened: " + path);
      const fresh = await this.handle(path);
      if (!fresh || fresh.kind !== "file") throw error;
      return load(fresh as FileSystemFileHandle);
    }
  }

  async size(path: string): Promise<number | null> {
    const handle = await this.handle(path);
    if (!handle || handle.kind !== "file") return null;
    return traced("size of " + path, async () => (await (handle as FileSystemFileHandle).getFile()).size);
  }

  async write(path: string, bytes: Uint8Array): Promise<void> {
    validPath(path);
    const dir = (await this.directory(parent(path), true))!;
    const existing = await lookup(dir, basename(path), path);
    if (existing && existing.kind !== "file") throw new Error("A directory blocks a file: " + path);
    const handle = (existing as FileSystemFileHandle | null) ??
      await traced("create file " + path, () => dir.getFileHandle(basename(path), { create: true }));
    try {
      await traced("write " + path + " (" + bytes.length + " bytes)", async () => {
        const output = await handle.createWritable();
        try { await output.write(arrayBuffer(bytes)); await output.close(); }
        catch (error) { await output.abort().catch(() => {}); throw error; }
      });
    } catch (error) {
      // getFileHandle({ create }) made an empty file; a failed first write must not leave it behind.
      if (!existing) await traced("remove " + path + " after a failed write", () => dir.removeEntry(handle.name)).catch(() => {});
      throw error;
    }
  }

  /** Chromium has move() on a file handle (FileSystemFileHandle.prototype); elsewhere the installer copies. */
  canMove(): boolean {
    return typeof FileSystemFileHandle !== "undefined" && typeof (FileSystemFileHandle.prototype as { move?: unknown }).move === "function";
  }

  async move(from: string, to: string): Promise<void> {
    validPath(from); validPath(to);
    const source = await this.handle(from);
    if (!source || source.kind !== "file") throw new Error("Missing file to move: " + from);
    const dir = (await this.directory(parent(to), true))!;
    const existing = await lookup(dir, basename(to), to);
    if (existing && existing.kind !== "file") throw new Error("A directory blocks a file: " + to);
    // The name already on the card keeps its casing, as write() keeps it.
    const name = existing?.name ?? basename(to);
    const move = () => (source as FileSystemHandle & { move(parent: FileSystemDirectoryHandle, name: string): Promise<void> }).move(dir, name);
    try { await traced("move " + from + " to " + to, move); }
    catch (error) {
      // A move can fail after the rename took effect. Then the file at the destination is the
      // only copy: it is never removed, and the installer verifies it where it is.
      if (!existing || !await this.handle(from)) throw error;
      // Where a move does not replace an existing file, the old file goes first; the staged copy
      // is still there if the move then fails, and the installer copies it instead.
      await traced("remove " + to + " before the move", () => dir.removeEntry(existing.name));
      await traced("move " + from + " to " + to, move);
    }
  }

  async removeTree(path: string, removed: () => void): Promise<void> {
    if (key(path) !== "rfupdate/staging" && key(path) !== "rfupdate/native-writes") throw new Error("Refusing recursive removal outside updater staging.");
    const outer = await this.directory(parent(path));
    const handle = outer && await lookup(outer, basename(path), path, "directory");
    if (!outer || !handle) return;
    if (handle.kind !== "directory") throw new Error("Expected a directory: " + path);
    // Each folder is emptied entry by entry through the handle already held, then removed on its
    // own (see remove() for why not { recursive: true }); no path is looked up from the root again.
    const empty = async (dir: FileSystemDirectoryHandle, where: string): Promise<void> => {
      const entries: FileSystemHandle[] = [];
      for await (const entry of dir.values()) entries.push(entry);
      for (const entry of entries) {
        const inner = where + "/" + entry.name;
        if (entry.kind === "directory") await empty(entry as FileSystemDirectoryHandle, inner);
        await traced("remove " + inner, () => dir.removeEntry(entry.name));
        if (entry.kind === "file") removed();
      }
    };
    await empty(handle as FileSystemDirectoryHandle, path);
    await traced("remove " + path, () => outer.removeEntry(handle.name));
  }

  async remove(path: string, recursive = false): Promise<void> {
    validPath(path);
    const dir = await this.directory(parent(path));
    const handle = dir && await lookup(dir, basename(path), path);
    if (!dir || !handle) return;
    // A folder is emptied entry by entry and then removed on its own: on Android, Chrome's
    // removeEntry with { recursive: true } through the system's storage access was seen not to
    // return for a folder whose files were already gone.
    if (recursive && handle.kind === "directory") {
      for (const entry of await this.list(path)) await this.remove(path + "/" + entry.name, true);
    }
    await traced("remove " + path, () => dir.removeEntry(handle.name));
  }
}
