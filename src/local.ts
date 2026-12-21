import type { PackageId, Release } from "./model.js";
import { UNKNOWN_VERSION, validateRelease } from "./catalog.js";
import { decoder, isHash, sha256, normaliseHash } from "./hash.js";
import { key } from "./paths.js";
import { ethosRoot } from "./prepare.js";
import { coreLayouts, ethosVersion, scriptsVersion, suiteVersion } from "./recognise.js";
import { MAX_ARCHIVE_BYTES, readZip } from "./zip.js";
import { debug, traced } from "./trace.js";

/** How a local ZIP was checked: it is a published release, it matches the SHA-256 the pilot
 * entered, or neither (installed only after an explicit confirmation). */
export type LocalCheck = "official" | "checksum" | "unverified";
export interface LocalZip { release: Release; check: LocalCheck }
export type LocalZipProblem = "error.zipSize" | "error.hashFormat" | "error.hashMismatch";
/** A refusal named by its message key, so each front end words it in the pilot's language. */
export class LocalZipError extends Error {
  constructor(readonly key: LocalZipProblem) { super(key); }
}

const RECORDED = /^[0-9][0-9A-Za-z.-]{0,80}$/;
const MAX_VERSION_FILE = 1024 * 1024;

/** The version a package ZIP names in its own files, read as on a card (src/recognise.ts);
 * null when it names none or the file cannot be read. Only that one file is unpacked. */
export async function packageVersion(id: PackageId, bytes: Uint8Array): Promise<string | null> {
  try {
    const entries = new Map(readZip(bytes).map((entry) => [key(entry.name), entry]));
    const text = async (path: string) => {
      const entry = entries.get(key(path));
      return entry && entry.size <= MAX_VERSION_FILE ? decoder.decode(await entry.data()) : null;
    };
    let found: string | null;
    if (id === "edgetx-suite") {
      const layouts = coreLayouts.filter((layout) => entries.has(key(layout + "/lib/version.lua")));
      found = layouts.length === 1 ? suiteVersion(await text(layouts[0] + "/lib/version.lua")) : null;
    } else if (id === "lua-scripts") {
      found = scriptsVersion(await text("SCRIPTS/RF2/rf2.lua"));
    } else {
      found = ethosVersion(await text(ethosRoot(new Set(entries.keys())) + "main.lua")).version;
    }
    return found !== null && RECORDED.test(found) ? found : null;
  } catch {
    return null;
  }
}

/**
 * Check a local ZIP before anything is written. A SHA-256 that was entered must match exactly.
 * A ZIP that is a published release of the chosen package (same SHA-256 and size) is that
 * release, with the catalogue's version and language. Any other ZIP is recorded with the
 * version from its own files ("unknown" if they name none) and language "all": the whole
 * package is installed as it is, nothing is chosen by language. Without an entered SHA-256 it
 * is marked unverified.
 */
export async function examineLocalZip(id: PackageId, name: string, bytes: Uint8Array, expected: string,
  releases: readonly Release[]): Promise<LocalZip> {
  if (bytes.length > MAX_ARCHIVE_BYTES) throw new LocalZipError("error.zipSize");
  const wanted = normaliseHash(expected);
  if (wanted && !isHash(wanted)) throw new LocalZipError("error.hashFormat");
  const digest = await sha256(bytes);
  debug("Local ZIP " + name + ": " + bytes.length + " bytes, SHA-256 " + digest);
  if (wanted && digest !== wanted) throw new LocalZipError("error.hashMismatch");
  debug(wanted ? "Local ZIP: the entered SHA-256 matches" : "Local ZIP: no SHA-256 entered");
  const official = releases.find((release) => release.packageId === id && release.sha256 === digest && release.size === bytes.length);
  if (official) {
    debug("Local ZIP: published release " + official.tag + " (" + official.asset + ")");
    return { release: official, check: "official" };
  }
  debug("Local ZIP: no published release matches");
  const found = await traced("reading the version from the package", () => packageVersion(id, bytes));
  debug("Local ZIP: version from the package: " + (found ?? "none"));
  const release = validateRelease({ packageId: id, tag: "local", version: found ?? UNKNOWN_VERSION,
    language: "all", channel: "local", asset: name, file: "", size: bytes.length, sha256: digest, ...(wanted ? {} : { unverified: true }) });
  return { release, check: wanted ? "checksum" : "unverified" };
}
