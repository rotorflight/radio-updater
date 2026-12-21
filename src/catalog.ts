import type { Catalog, Channel, PackageId, Release } from "./model.js";
import { isHash, sha256 } from "./hash.js";
import { policies, policyFor } from "./policies.js";
import { validPath } from "./paths.js";
import { MAX_ARCHIVE_BYTES } from "./zip.js";
import { validateNotes } from "./release-notes.js";
import { debug, traced } from "./trace.js";

const channels: readonly Channel[] = ["release", "candidate", "snapshot", "local"];
/** The version recorded for a local ZIP whose own files name none. */
export const UNKNOWN_VERSION = "unknown";
export const tagPattern = /^(release|snapshot)\/([0-9][0-9A-Za-z.-]{0,80})$/;

export function channelForTag(tag: string): Exclude<Channel, "local"> | null {
  const match = tagPattern.exec(tag);
  if (!match) return null;
  if (match[1] === "snapshot") return "snapshot";
  return /(?:^|[-.])RC\d+/i.test(match[2]) ? "candidate" : "release";
}

// The name is derived from the exact published tag; unrelated updater ZIPs,
// sound packs and source archives cannot enter the catalogue.
export function matchAsset(id: PackageId, tag: string, asset: string): { version: string; language: string } | null {
  const version = tagPattern.exec(tag)?.[2];
  if (!version) return null;
  if (id === "lua-scripts") {
    const expected = "rotorflight-lua-scripts-" + (tag.startsWith("snapshot/") ? "snapshot-" : "") + version + ".zip";
    return asset === expected ? { version, language: "all" } : null;
  }
  const prefix = id === "edgetx-suite" ? "rfsuite-radio-install-v" + version + "_" :
    asset.startsWith("rotorflight-lua-ethos-suite-lite-") ? "rotorflight-lua-ethos-suite-lite-" + version + "-" :
      "rotorflight-lua-ethos-suite-" + version + "-";
  if (!asset.startsWith(prefix) || !asset.endsWith(".zip")) return null;
  const language = asset.slice(prefix.length, -4);
  return /^[a-z]{2}(?:-[a-z]{2})?$/.test(language) ? { version, language } : null;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object.");
  return value as Record<string, unknown>;
}
export function validateRelease(value: unknown): Release {
  const row = record(value);
  const policy = policyFor(row.packageId);
  // A local ZIP whose own files name no version is recorded as "unknown".
  if (typeof row.tag !== "string" || typeof row.version !== "string" ||
      !(/^[0-9][0-9A-Za-z.-]{0,80}$/.test(row.version) || (row.version === UNKNOWN_VERSION && row.channel === "local")) ||
      typeof row.language !== "string" || !/^(?:all|[a-z]{2}(?:-[a-z]{2})?)$/.test(row.language) ||
      !channels.includes(row.channel as Channel) || typeof row.asset !== "string" || typeof row.file !== "string" ||
      !Number.isSafeInteger(row.size) || Number(row.size) <= 0 || Number(row.size) > MAX_ARCHIVE_BYTES ||
      !isHash(row.sha256)) throw new Error("Invalid release metadata.");
  if (row.asset.includes("/") || !row.asset.toLowerCase().endsWith(".zip")) throw new Error("Invalid release asset name.");
  validPath(row.asset);
  if (row.channel !== "local") {
    const identity = matchAsset(policy.id, row.tag, row.asset);
    if (!identity || identity.version !== row.version || identity.language !== row.language || channelForTag(row.tag) !== row.channel ||
        row.file !== "packages/" + policy.id + "/" + row.asset) throw new Error("Invalid catalogue asset mapping.");
    validPath(row.file);
  } else if (row.file !== "" || row.tag !== "local") {
    throw new Error("Invalid local ZIP metadata.");
  }
  if (row.unverified !== undefined && (row.unverified !== true || row.channel !== "local")) throw new Error("Invalid local ZIP metadata.");
  if (row.githubAssetId !== undefined && (!Number.isSafeInteger(row.githubAssetId) || Number(row.githubAssetId) <= 0)) throw new Error("Invalid GitHub asset ID.");
  if (row.published !== undefined && (typeof row.published !== "string" || !Number.isFinite(Date.parse(row.published)))) throw new Error("Invalid publish date.");
  return row as unknown as Release;
}

export function validateCatalog(value: unknown): Catalog {
  const source = record(value);
  if (source.format !== 1 || typeof source.generatedAt !== "string" || !Number.isFinite(Date.parse(source.generatedAt)) ||
      !Array.isArray(source.releases) || source.releases.length > 3000) throw new Error("Invalid catalogue.");
  if (!Array.isArray(source.packages) || source.packages.length !== Object.keys(policies).length) throw new Error("Missing package policies in the catalogue.");
  const policyIds = new Set<PackageId>();
  for (const rawPolicy of source.packages) {
    const row = record(rawPolicy);
    const expected = policyFor(row.id);
    if (policyIds.has(expected.id) || row.name !== expected.name || row.system !== expected.system || row.repository !== expected.repository) {
      throw new Error("Catalogue package policy differs from the reviewed policy.");
    }
    for (const field of ["replaceTrees", "mergeTrees", "entryFiles", "protectedPaths", "requiredFiles"] as const) {
      if (!Array.isArray(row[field]) || JSON.stringify(row[field]) !== JSON.stringify(expected[field])) {
        throw new Error("Catalogue package ownership differs from the reviewed policy.");
      }
    }
    policyIds.add(expected.id);
  }
  const releases = source.releases.map(validateRelease);
  const unique = new Set<string>();
  for (const release of releases) {
    if (release.channel === "local" || unique.has(release.file)) throw new Error("Duplicate or local release in catalogue.");
    unique.add(release.file);
  }
  return { format: 1, generatedAt: source.generatedAt, packages: Object.values(policies), releases, notes: validateNotes(source.notes) };
}

export async function assertArchive(release: Release, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength !== release.size || await sha256(bytes) !== release.sha256) throw new Error("Archive size or SHA-256 does not match the selected release.");
}

export async function readResponse(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.ok || !response.body) throw new Error("Download failed: HTTP " + response.status);
  const length = response.headers.get("content-length");
  if (length && Number(length) > maxBytes) throw new Error("Download exceeds its allowed size.");
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      if (size > maxBytes) throw new Error("Download exceeds its allowed size.");
      parts.push(item.value);
    }
  } finally { await reader.cancel(); reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.length; }
  return bytes;
}

export async function checkGithubDigest(release: Release): Promise<"github" | "catalogue"> {
  if (!release.githubAssetId) return "catalogue";
  const url = "https://api.github.com/repos/" + policyFor(release.packageId).repository + "/releases/assets/" + release.githubAssetId;
  let metadata: Record<string, unknown>;
  try {
    const response = await fetch(url, { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) return "catalogue";
    metadata = await response.json();
  } catch { return "catalogue"; }
  if (metadata.name !== release.asset || metadata.size !== release.size) throw new Error("GitHub release asset differs from the catalogue.");
  if (metadata.digest === null || metadata.digest === undefined) return "catalogue";
  if (metadata.digest !== "sha256:" + release.sha256) throw new Error("GitHub SHA-256 differs from the catalogue.");
  return "github";
}

export async function downloadRelease(release: Release, base: URL): Promise<{ bytes: Uint8Array; verifiedBy: "github" | "catalogue" }> {
  validateRelease(release);
  if (release.channel === "local") throw new Error("Choose a local ZIP.");
  const url = new URL(release.file, base);
  if (url.origin !== base.origin || !url.href.startsWith(base.href)) throw new Error("Package must be hosted with the catalogue.");
  const bytes = await traced("download " + release.asset, async () => readResponse(await fetch(url), release.size));
  await assertArchive(release, bytes);
  debug("Download " + release.asset + ": " + bytes.length + " bytes; size and SHA-256 match the catalogue");
  const verifiedBy = await traced("GitHub digest of " + release.asset, () => checkGithubDigest(release));
  debug("GitHub digest: " + (verifiedBy === "github" ? "matches" : "not published or not reachable"));
  return { bytes, verifiedBy };
}
