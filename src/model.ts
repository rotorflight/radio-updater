export type RadioSystem = "EdgeTX" | "Ethos";
export type PackageId = "edgetx-suite" | "lua-scripts" | "ethos-suite";
export type Channel = "release" | "candidate" | "snapshot" | "local";

export interface PackagePolicy {
  id: PackageId;
  name: string;
  system: RadioSystem;
  repository: string;
  replaceTrees: readonly string[];
  mergeTrees: readonly string[];
  entryFiles: readonly string[];
  protectedPaths: readonly string[];
  requiredFiles: readonly string[];
}

export interface Release {
  packageId: PackageId;
  tag: string;
  version: string;
  language: string;
  channel: Channel;
  asset: string;
  file: string;
  size: number;
  sha256: string;
  githubAssetId?: number;
  published?: string;
  /** A local ZIP checked against neither a published release nor a SHA-256 the pilot entered. */
  unverified?: true;
}

export interface Catalog {
  format: 1;
  generatedAt: string;
  packages: PackagePolicy[];
  releases: Release[];
  /** The release notes (GitHub release body) per package and tag, as plain text. */
  notes?: ReleaseNote[];
}

export interface ReleaseNote {
  packageId: PackageId;
  tag: string;
  body: string;
}

export interface InstalledPackage {
  id: PackageId;
  version: string | null;
  language: string | null;
  build: string | null;
  layout?: string;
}

export interface CardInfo {
  system: RadioSystem | "unknown";
  board: string | null;
  firmware: string | null;
  packages: InstalledPackage[];
  leftovers: string[];
  /** Which radio storage the folder is, from its marker file (Ethos: sdcard.cpuid, radio.cpuid, flash.cpuid). */
  storage: "sdcard" | "radio" | "flash" | null;
  /** EdgeTX's virtual firmware drive in its bootloader (EDGETX_UF2), which is not the SD card. */
  firmwareDrive: boolean;
  /** Whether the folder has a scripts folder (any casing). */
  scripts: boolean;
}

export interface Entry {
  name: string;
  kind: "file" | "directory";
}

// Only paths relative to the selected card root may reach a store.
export interface CardStore {
  readonly label: string;
  /** `expected`: the kind the caller looks for, where it knows it; a store may open that kind first. */
  kind(path: string, expected?: Entry["kind"]): Promise<Entry["kind"] | null>;
  list(path: string): Promise<Entry[]>;
  read(path: string): Promise<Uint8Array | null>;
  /** The size of a file without reading it; a store without it is read instead. */
  size?(path: string): Promise<number | null>;
  /** The bytes of a file of exactly this size, looked up once; null for another size or no file. */
  readSized?(path: string, size: number): Promise<Uint8Array | null>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  /** `expected`: a file or a folder, where the caller knows which it removes. */
  remove(path: string, recursive?: boolean, expected?: Entry["kind"]): Promise<void>;
  /** Rename a file to another place on the same card, replacing a file there; a store without it copies. */
  move?(from: string, to: string): Promise<void>;
  /** Whether move() can work here at all; asked once before files are moved. */
  canMove?(): boolean;
  /** Remove one of the updater's own folders (RFUPDATE/staging, RFUPDATE/native-writes) in one walk, calling removed() per file. */
  removeTree?(path: string, removed: () => void): Promise<void>;
  /** Runs one operation (a recognition, an installation, a resume, a cancel) with what the store
   * learns about the card kept for its duration only; nested calls share it. */
  operation?<T>(work: () => Promise<T>): Promise<T>;
}

export interface FileRecord {
  path: string;
  size: number;
  sha256: string;
}

export interface PreparedFile extends FileRecord {
  bytes: Uint8Array;
}

export interface PreparedPackage {
  release: Release;
  files: PreparedFile[];
  protectedCount: number;
}

export type Phase = "staging" | "ready" | "applying" | "complete";
export interface Transaction {
  format: 1;
  phase: Phase;
  release: Release;
  files: FileRecord[];
  protectedCount: number;
  /** Files the card already held byte for byte when the installation was planned: neither staged nor moved. */
  unchanged?: string[];
}
export interface Progress {
  phase: string;
  done: number;
  total: number;
  detail?: string;
}
export type ProgressListener = (progress: Progress) => void;
