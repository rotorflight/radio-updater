import type { CardStore, Entry } from "./model.js";
import { arrayBuffer } from "./hash.js";
import { basename, key, parent, validPath } from "./paths.js";
import { debug, note, traced } from "./trace.js";

const isMissing = (error: unknown) => error instanceof DOMException && error.name === "NotFoundError";
const isMismatch = (error: unknown) => error instanceof DOMException && error.name === "TypeMismatchError";
const isInvalidState = (error: unknown) => error instanceof DOMException && error.name === "InvalidStateError";

// Chromium rejects a File System Access call with InvalidStateError ("An operation that depends on
// state cached in an interface object was made but the state had changed since it was read from
// disk") when the browser's own file call failed without a more specific reason
// (base::File::FILE_ERROR_FAILED). Opening a handle, getFile(), writing, moving and removing can all
// fail that way; reading the bytes of a File that is out of date fails with NotReadableError
// instead. On a FAT card the same call succeeds a moment later, as a resumed installation showed. Such
// a call is therefore tried again, a few times with growing pauses, each time from a fresh lookup
// from the card root, so no handle or File from the failed attempt is used again. No other error is
// retried; after the last attempt the error stands and the installation can be resumed.
let retryPauses: readonly number[] = [100, 300, 1000];
/** For tests: the pauses before each retry (their count is the number of retries). */
export function setRetryPauses(pauses: readonly number[]) { retryPauses = pauses; }
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs one card operation, again after an InvalidStateError while `again()` (asked before each retry) allows it. */
async function settle<T>(operation: string, path: string, work: () => Promise<T>, again: () => Promise<boolean> = async () => true): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const start = performance.now();
    try { return await work(); }
    catch (error) {
      if (!isInvalidState(error) || attempt > retryPauses.length || !await again()) throw error;
      const wait = retryPauses[attempt - 1];
      note("Retrying " + operation + " " + path + ": the card changed the file after it was opened (attempt " + attempt + " of " + retryPauses.length + ")");
      debug("retry " + operation + " " + path + ": InvalidStateError after " + Math.round(performance.now() - start) + " ms, next attempt in " + wait + " ms");
      await pause(wait);
    }
  }
}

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
    if (path === "") return "directory";
    return settle("lookup", path, async () => (await this.handle(path))?.kind ?? null);
  }

  async list(path: string): Promise<Entry[]> {
    return settle("list", path || "card root", () => this.listOnce(path));
  }

  private async listOnce(path: string): Promise<Entry[]> {
    const dir = await this.directory(path);
    if (!dir) return [];
    return traced("list " + (path || "card root"), async () => {
      const result: Entry[] = [];
      for await (const entry of dir.values()) result.push({ name: entry.name, kind: entry.kind });
      return result;
    });
  }

  /** The handle, the File and its bytes all come from the one attempt: a File is never read twice. */
  async read(path: string): Promise<Uint8Array | null> {
    return settle("read", path, async () => {
      const handle = await this.handle(path);
      if (!handle) return null;
      if (handle.kind !== "file") throw new Error("Expected a file: " + path);
      return traced("read " + path, async () => {
        const file = await (handle as FileSystemFileHandle).getFile();
        if (file.size > 256 * 1024 * 1024) throw new Error("Unsupported file read: " + path);
        return new Uint8Array(await file.arrayBuffer());
      });
    });
  }

  async size(path: string): Promise<number | null> {
    return settle("size of", path, async () => {
      const handle = await this.handle(path);
      if (!handle || handle.kind !== "file") return null;
      return traced("size of " + path, async () => (await (handle as FileSystemFileHandle).getFile()).size);
    });
  }

  /** Each attempt writes the whole file from a fresh lookup and removes a file it created itself when it fails. */
  async write(path: string, bytes: Uint8Array): Promise<void> {
    validPath(path);
    return settle("write", path, () => this.writeOnce(path, bytes));
  }

  private async writeOnce(path: string, bytes: Uint8Array): Promise<void> {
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

  /** Tried again only while the staged file is still where it was (or the card refuses that lookup the
   * same way, when the next attempt looks again): a move that took effect is never repeated. */
  async move(from: string, to: string): Promise<void> {
    validPath(from); validPath(to);
    const staged = async () => {
      try { return (await this.handle(from))?.kind === "file"; }
      catch (error) { return isInvalidState(error); }
    };
    return settle("move", from + " to " + to, () => this.moveOnce(from, to), staged);
  }

  private async moveOnce(from: string, to: string): Promise<void> {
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

  /** A retry walks the folder again from the card root: what an earlier attempt removed is not listed again. */
  async removeTree(path: string, removed: () => void): Promise<void> {
    if (key(path) !== "rfupdate/staging" && key(path) !== "rfupdate/native-writes") throw new Error("Refusing recursive removal outside updater staging.");
    return settle("remove", path, () => this.removeTreeOnce(path, removed));
  }

  private async removeTreeOnce(path: string, removed: () => void): Promise<void> {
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

  /** A retry looks the entry up again: one an earlier attempt removed is simply not there. */
  async remove(path: string, recursive = false): Promise<void> {
    validPath(path);
    return settle("remove", path, () => this.removeOnce(path, recursive));
  }

  private async removeOnce(path: string, recursive: boolean): Promise<void> {
    const dir = await this.directory(parent(path));
    const handle = dir && await lookup(dir, basename(path), path);
    if (!dir || !handle) return;
    // A folder is emptied entry by entry and then removed on its own: on Android, Chrome's
    // removeEntry with { recursive: true } through the system's storage access was seen not to
    // return for a folder whose files were already gone.
    if (recursive && handle.kind === "directory") {
      for (const entry of await this.listOnce(path)) await this.removeOnce(path + "/" + entry.name, true);
    }
    await traced("remove " + path, () => dir.removeEntry(handle.name));
  }
}
