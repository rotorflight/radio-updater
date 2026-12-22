import type { CardStore, FileRecord } from "./model.js";
import { sha256 } from "./hash.js";
import { join, validPath } from "./paths.js";

export async function listFiles(store: CardStore, tree: string): Promise<string[]> {
  validPath(tree, true);
  const kind = await store.kind(tree, "directory");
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
/** Runs one card operation with the store's per-operation knowledge where it keeps any. */
export function inOperation<T>(store: CardStore, work: () => Promise<T>): Promise<T> {
  return store.operation ? store.operation(work) : work();
}

const cardErrors = new WeakSet<object>();
/** Marks an error as one of a card access. It stays the same error, for whoever handles it. */
export function fromCard(error: unknown): unknown { if (typeof error === "object" && error) cardErrors.add(error); return error; }
export const isFromCard = (error: unknown) => typeof error === "object" && !!error && cardErrors.has(error);

/** The card is full. The browser cannot say how much is free, only that a write found no room, so the
 * error names what the whole installation needs. The desktop app reads the free space (core.SpaceError). */
export class SpaceError extends Error {
  constructor(readonly needed: number) { super("The card is full. The whole installation needs about " + needed + " MB of free space on it."); this.name = "SpaceError"; }
}
/** An action stopped by the pilot (the Cancel button), after the current file or step. `phase`: the
 * step it stopped in; `written`: whether the installation had begun to write to the card (then its
 * journal stays, and Resume finishes it). */
export class Cancelled extends Error {
  constructor(readonly phase: string, readonly written: boolean) { super("Cancelled by the user: " + phase); this.name = "Cancelled"; }
}
/** The text (i18n key) for a stop: `installed` packages were finished by the same action before it. */
export function cancelledKey(written: boolean, installed: number): string {
  if (written) return installed ? "action.cancelledPartlyResume" : "action.cancelledResume";
  return installed ? "action.cancelledPartly" : "action.cancelledNothing";
}
