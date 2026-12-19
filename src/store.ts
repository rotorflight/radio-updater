import type { CardStore, FileRecord } from "./model.js";
import { sha256 } from "./hash.js";
import { join, validPath } from "./paths.js";

export async function listFiles(store: CardStore, tree: string): Promise<string[]> {
  validPath(tree, true);
  const kind = await store.kind(tree);
  if (!kind) return [];
  if (kind !== "directory") throw new Error("Expected a directory: " + tree);
  const result: string[] = [];
  let pending = [tree];
  while (pending.length) {
    const current = pending.pop()!;
    for (const entry of await store.list(current)) {
      const path = join(current, entry.name);
      if (entry.kind === "directory") pending.push(path);
      else result.push(path);
    }
  }
  return result;
}
export async function matchesFile(store: CardStore, path: string, record: FileRecord): Promise<boolean> {
  const bytes = await store.read(path);
  return !!bytes && bytes.length === record.size && await sha256(bytes) === record.sha256;
}
export async function requireFile(store: CardStore, path: string, record: FileRecord): Promise<Uint8Array> {
  const bytes = await store.read(path);
  if (!bytes || bytes.length !== record.size || await sha256(bytes) !== record.sha256) throw new Error("File verification failed: " + path);
  return bytes;
}
export async function writeVerified(store: CardStore, path: string, bytes: Uint8Array, record: FileRecord): Promise<void> {
  await store.write(path, bytes);
  await requireFile(store, path, record);
}
export async function readText(store: CardStore, path: string): Promise<string | null> {
  const value = await store.read(path);
  return value === null ? null : new TextDecoder().decode(value);
}
