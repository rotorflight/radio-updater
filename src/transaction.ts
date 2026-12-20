import type { CardStore, FileRecord, PackagePolicy, Phase, PreparedPackage, ProgressListener, Release, Transaction } from "./model.js";
import { validateRelease } from "./catalog.js";
import { decoder, encoder, isHash, sha256 } from "./hash.js";
import { checkUniquePaths, key, parent, validPath, within } from "./paths.js";
import { isEntry, isAllowed, policyFor, protectedPath, validatePackagePaths } from "./policies.js";
import { preparePackage } from "./prepare.js";
import { recognise } from "./recognise.js";
import { listFiles, matchesFile, requireFile, writeVerified } from "./store.js";

export const WORKSPACE = "RFUPDATE";
const STATE = WORKSPACE + "/transaction.json";
const STAGING = WORKSPACE + "/staging";
const RESERVE = WORKSPACE + "/reserve.bin";
const SCRATCH = WORKSPACE + "/native-writes";
const phases: readonly Phase[] = ["staging", "ready", "applying", "complete"];
const maxStateBytes = 8 * 1024 * 1024;
const maxFileCount = 20_000;
const maxTotalBytes = 256 * 1024 * 1024;

function validateTransaction(value: unknown): Transaction {
  if (!value || typeof value !== "object") throw new Error("Unrecognised updater state.");
  const tx = value as Transaction;
  if (tx.format !== 1 || !phases.includes(tx.phase) || !Array.isArray(tx.files) ||
      tx.files.length === 0 || tx.files.length > maxFileCount || !Number.isSafeInteger(tx.protectedCount) || tx.protectedCount < 0) {
    throw new Error("Unrecognised updater state.");
  }
  tx.release = validateRelease(tx.release);
  const policy = policyFor(tx.release.packageId);
  let total = 0;
  for (const file of tx.files) {
    if (!file || typeof file.path !== "string" || !Number.isSafeInteger(file.size) || file.size < 0 || !isHash(file.sha256)) {
      throw new Error("Invalid updater file record.");
    }
    total += file.size;
  }
  if (total > maxTotalBytes) throw new Error("Unsupported updater state size.");
  checkUniquePaths(tx.files.map((file) => file.path));
  validatePackagePaths(policy, tx.files.map((file) => file.path));
  return tx;
}

export async function pendingTransaction(store: CardStore): Promise<Transaction | null> {
  const kind = await store.kind(WORKSPACE);
  if (!kind) return null;
  if (kind !== "directory") throw new Error("The card already contains a file named " + WORKSPACE + ".");
  const state = await store.read(STATE);
  if (!state) {
    const entries = await store.list(WORKSPACE);
    if (entries.length === 0) return null;
    // Interrupted while the desktop app wrote its first journal: the scratch
    // folder only ever holds temporary copies, and the next cleanup removes it.
    if (entries.length === 1 && key(entries[0].name) === "native-writes" && entries[0].kind === "directory" &&
        (await store.list(SCRATCH)).every((entry) => entry.kind === "file")) return null;
    throw new Error("Unrecognised RFUPDATE folder. Leave it intact and inspect it before updating.");
  }
  if (state.length > maxStateBytes) throw new Error("Updater state exceeds its size limit.");
  try { return validateTransaction(JSON.parse(decoder.decode(state))); }
  catch (error) { throw new Error("Cannot read the existing updater transaction: " + String(error)); }
}

async function saveState(store: CardStore, tx: Transaction, phase: Phase): Promise<void> {
  const next = { ...tx, phase };
  validateTransaction(next);
  const bytes = encoder.encode(JSON.stringify(next));
  if (bytes.length > maxStateBytes) throw new Error("Updater state exceeds its size limit.");
  await writeVerified(store, STATE, bytes, { path: STATE, size: bytes.length, sha256: await sha256(bytes) });
  tx.phase = phase;
}

async function verifyCard(store: CardStore, policy: PackagePolicy): Promise<void> {
  const card = await recognise(store);
  if (card.system !== policy.system) throw new Error("Select the root of a " + policy.system + " radio card.");
}

function stagePath(path: string): string {
  return STAGING + "/" + validPath(path);
}

async function parallel<T>(items: readonly T[], task: (item: T) => Promise<void>): Promise<void> {
  let index = 0;
  let failure: unknown;
  let failed = false;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (!failed && index < items.length) {
      const item = items[index++];
      try { await task(item); }
      catch (error) { if (!failed) failure = error; failed = true; }
    }
  }));
  if (failed) throw failure;
}

function progressCounter(phase: string, total: number, listener: ProgressListener) {
  let done = 0;
  listener({ phase, done, total });
  return (detail?: string) => listener({ phase, done: ++done, total, detail });
}
async function verifyFiles(store: CardStore, files: readonly FileRecord[], path: (file: FileRecord) => string, phase: string, listener: ProgressListener) {
  const progress = progressCounter(phase, files.length, listener);
  await parallel(files, async (file) => {
    await requireFile(store, path(file), file);
    progress(file.path);
  });
}

function samePlan(tx: Transaction, prepared: PreparedPackage): boolean {
  if (tx.release.sha256 !== prepared.release.sha256 || tx.release.packageId !== prepared.release.packageId ||
      tx.release.size !== prepared.release.size || tx.files.length !== prepared.files.length) return false;
  const expected = new Map(tx.files.map((file) => [key(file.path), file]));
  return prepared.files.every((file) => {
    const record = expected.get(key(file.path));
    return record?.path === file.path && record.size === file.size && record.sha256 === file.sha256;
  });
}

async function stage(store: CardStore, tx: Transaction, prepared: PreparedPackage, listener: ProgressListener) {
  if (!samePlan(tx, prepared)) throw new Error("Choose exactly the original package ZIP to resume staging.");
  const progress = progressCounter("Staging package", prepared.files.length, listener);
  await parallel(prepared.files, async (file) => {
    const destination = stagePath(file.path);
    if (!await matchesFile(store, destination, file)) await writeVerified(store, destination, file.bytes, file);
    progress(file.path);
  });
  await verifyFiles(store, tx.files, (file) => stagePath(file.path), "Verifying staging", listener);
  if (tx.phase === "staging") await saveState(store, tx, "ready");
}

async function capacityProbe(store: CardStore, tx: Transaction, listener: ProgressListener) {
  const size = tx.files.reduce((sum, file) => sum + file.size, 0);
  listener({ phase: "Checking allocation", done: 0, total: size });
  // This real write is an early failure probe, not a physical free-space guarantee.
  await store.write(RESERVE, new Uint8Array(size));
  // The size is enough to show the space was allocated; reading the whole file back doubled the
  // time on a radio's slow USB storage.
  const written = store.size ? await store.size(RESERVE) : (await store.read(RESERVE))?.length;
  if (written !== size) throw new Error("Allocation check failed.");
  await store.remove(RESERVE);
  listener({ phase: "Checking allocation", done: size, total: size });
}

function previousEntryPaths(policy: PackagePolicy): string[] {
  return policy.entryFiles.flatMap((entry) => [entry, entry + "c", entry + ".crswap", entry + "c.crswap"]);
}
async function checkEntryPaths(store: CardStore, policy: PackagePolicy): Promise<void> {
  for (const path of previousEntryPaths(policy)) {
    if (await store.kind(path) === "directory") throw new Error("A directory blocks an entry file: " + path);
  }
}
async function removeEntryFiles(store: CardStore, policy: PackagePolicy) {
  await checkEntryPaths(store, policy);
  for (const path of previousEntryPaths(policy)) {
    if (await store.kind(path) === "file") await store.remove(path);
    if (await store.kind(path)) throw new Error("Could not remove the previous entry: " + path);
  }
}

async function pruneEmpty(store: CardStore, tree: string, policy: PackagePolicy): Promise<void> {
  if (protectedPath(policy, tree) || await store.kind(tree) !== "directory") return;
  for (const entry of await store.list(tree)) {
    if (entry.kind === "directory") await pruneEmpty(store, tree + "/" + entry.name, policy);
  }
  if ((await store.list(tree)).length === 0) await store.remove(tree);
}

async function planPrune(store: CardStore, policy: PackagePolicy, tx: Transaction): Promise<string[]> {
  const wanted = new Set(tx.files.map((file) => key(file.path)));
  const stale: string[] = [];
  for (const tree of policy.replaceTrees) {
    for (const path of await listFiles(store, tree)) {
      if (!protectedPath(policy, path) && !wanted.has(key(path))) stale.push(path);
    }
  }
  return stale;
}
async function checkDestinations(store: CardStore, policy: PackagePolicy, tx: Transaction, stale: readonly string[]) {
  const removed = new Set(stale.map(key));
  const checked = new Set<string>();
  for (const file of tx.files) {
    const ancestors: string[] = [];
    for (let directory = parent(file.path); directory; directory = parent(directory)) ancestors.unshift(directory);
    let clear = true;
    for (const directory of ancestors) {
      if (checked.has(key(directory))) continue;
      const kind = await store.kind(directory);
      if (kind === "file") {
        if (removed.has(key(directory))) { clear = false; break; }
        throw new Error("A file blocks a directory: " + directory);
      }
      checked.add(key(directory));
      if (!kind) { clear = false; break; }
    }
    if (clear && await store.kind(file.path) === "directory" && !(policy.replaceTrees.some((tree) => within(file.path, tree)) &&
        (await listFiles(store, file.path)).every((path) => removed.has(key(path))))) {
      throw new Error("A directory blocks a file: " + file.path);
    }
  }
}
async function prune(store: CardStore, policy: PackagePolicy, stale: readonly string[], listener: ProgressListener) {
  const done = progressCounter("Removing obsolete package files", stale.length, listener);
  for (const path of stale) {
    if (!isAllowed(policy, path)) throw new Error("Refusing to remove an unowned file: " + path);
    await store.remove(path);
    done(path);
  }
  for (const tree of policy.replaceTrees) await pruneEmpty(store, tree, policy);
}

async function copyGroup(store: CardStore, tx: Transaction, policy: PackagePolicy, entries: boolean, listener: ProgressListener) {
  const files = tx.files.filter((file) => isEntry(policy, file.path) === entries);
  const done = progressCounter(entries ? "Restoring entry files" : "Installing code and resources", files.length, listener);
  await parallel(files, async (file) => {
    if (!isAllowed(policy, file.path)) throw new Error("Refusing to install outside the package.");
    if (!await matchesFile(store, file.path, file)) {
      const bytes = await requireFile(store, stagePath(file.path), file);
      await writeVerified(store, file.path, bytes, file);
    }
    done(file.path);
  });
}

async function cleanup(store: CardStore): Promise<void> {
  // The caller must have validated the state as its own transaction before cleanup.
  await store.remove(STAGING, true);
  await store.remove(SCRATCH, true);
  await store.remove(RESERVE);
  const remaining = await store.list(WORKSPACE);
  if (remaining.some((entry) => key(entry.name) !== "transaction.json" && key(entry.name) !== "transaction.json.crswap")) {
    throw new Error("Unexpected files remain in RFUPDATE; inspect them before clearing the transaction.");
  }
  await store.remove(STATE + ".crswap");
  await store.remove(STATE);
  if ((await store.list(WORKSPACE)).length === 0) await store.remove(WORKSPACE);
}

async function finish(store: CardStore, tx: Transaction, listener: ProgressListener) {
  await verifyFiles(store, tx.files, (file) => file.path, "Verifying installation", listener);
  if (tx.phase !== "complete") await saveState(store, tx, "complete");
  await cleanup(store);
  listener({ phase: "Installation complete", done: 1, total: 1 });
}

async function apply(store: CardStore, tx: Transaction, listener: ProgressListener) {
  const policy = policyFor(tx.release.packageId);
  await verifyCard(store, policy);
  if (tx.phase === "complete") { await finish(store, tx, listener); return; }
  if (tx.phase !== "ready" && tx.phase !== "applying") throw new Error("The package has not been fully staged.");
  await verifyFiles(store, tx.files, (file) => stagePath(file.path), "Verifying staging", listener);
  // Discover existing ownership and directory conflicts before the irreversible
  // phase whenever the old installation is still complete.
  await checkEntryPaths(store, policy);
  const stale = await planPrune(store, policy, tx);
  await checkDestinations(store, policy, tx, stale);
  if (tx.phase === "ready") {
    await capacityProbe(store, tx, listener);
    // Persist the destructive boundary before removing a single installed entry.
    await saveState(store, tx, "applying");
  }
  await removeEntryFiles(store, policy);
  await prune(store, policy, stale, listener);
  await copyGroup(store, tx, policy, false, listener);
  // Keep the staging source intact throughout the installation.
  await copyGroup(store, tx, policy, true, listener);
  await finish(store, tx, listener);
}

export async function installPackage(store: CardStore, release: Release, bytes: Uint8Array, listener: ProgressListener = () => {}): Promise<void> {
  await verifyCard(store, policyFor(release.packageId));
  if (await pendingTransaction(store)) throw new Error("Finish or cancel the existing updater transaction first.");
  listener({ phase: "Checking archive", done: 0, total: 1 });
  const prepared = await preparePackage(release, bytes);
  listener({ phase: "Checking archive", done: 1, total: 1 });
  const tx: Transaction = {
    format: 1, phase: "staging", release: prepared.release, protectedCount: prepared.protectedCount,
    files: prepared.files.map(({ path, size, sha256 }) => ({ path, size, sha256 }))
  };
  await saveState(store, tx, "staging");
  await stage(store, tx, prepared, listener);
  await apply(store, tx, listener);
}

export async function resumeInstallation(store: CardStore, bytes?: Uint8Array, listener: ProgressListener = () => {}): Promise<void> {
  const tx = await pendingTransaction(store);
  if (!tx) throw new Error("There is no interrupted installation.");
  await verifyCard(store, policyFor(tx.release.packageId));
  if (tx.phase === "staging" && !bytes) throw new Error("Provide the original ZIP to complete staging.");
  if (bytes && tx.phase !== "complete") {
    // The original archive can repair missing or damaged staging even after the
    // destructive boundary. Never downgrade an applying transaction to ready.
    const prepared = await preparePackage(tx.release, bytes);
    await stage(store, tx, prepared, listener);
  }
  await apply(store, tx, listener);
}

export async function cancelInstallation(store: CardStore): Promise<void> {
  const tx = await pendingTransaction(store);
  if (!tx) throw new Error("There is no interrupted installation.");
  await verifyCard(store, policyFor(tx.release.packageId));
  if (tx.phase !== "staging" && tx.phase !== "ready") throw new Error("The existing installation has been modified. Resume the update to finish it.");
  await cleanup(store);
}
