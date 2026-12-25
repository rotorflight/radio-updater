import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { channelForTag, matchAsset, validateCatalog } from "../dist/app/catalog.js";
import { sha256 } from "../dist/app/hash.js";
import { policies } from "../dist/app/policies.js";
import { preparePackage } from "../dist/app/prepare.js";
import { asRelease, catalogueNotes, discoverOfficialAssets, downloadOfficialAsset, remoteCatalogue } from "../dist/app/github.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, "dist");
const cached = process.argv.includes("--cached");
const metadataOnly = process.argv.includes("--metadata-only");
if (cached && metadataOnly) throw new Error("Choose either cached packages or metadata-only mode.");
const locale = process.argv.find((arg) => arg.startsWith("--locale="))?.slice(9);
if (locale && !/^[a-z]{2}(?:-[a-z]{2})?$/.test(locale)) throw new Error("Invalid locale.");
const maxDeploymentBytes = 900 * 1024 * 1024;
const token = process.env.GITHUB_TOKEN;
const releases = [];
let deploymentBytes = 0;

// A lost connection does not end the build at once; the log names every further try.
const retrying = (error, attempt, tries) => console.log("Connection lost (" + (error.cause?.message || error.cause?.code || error.message) + "), try " + attempt + " of " + tries);

const skipped = [];
let discovered = []; // the live listing, for the release notes

async function publish(release, bytes, { optional = false } = {}) {
  // Every release is offered, but an older one whose package does not fit today's layout
  // (or that would push the site past its size budget) is left out and named in the log.
  if (deploymentBytes + bytes.length > maxDeploymentBytes) {
    if (!optional) throw new Error("Catalogue exceeds the deployment size budget.");
    skipped.push(release.packageId + " " + release.tag + " " + release.language + ": size budget");
    return;
  }
  let prepared;
  try { prepared = await preparePackage(release, bytes); }
  catch (error) {
    if (!optional) throw error;
    skipped.push(release.packageId + " " + release.tag + " " + release.language + ": " + error.message);
    return;
  }
  deploymentBytes += bytes.length;
  const target = path.resolve(dist, release.file);
  if (!target.startsWith(path.resolve(dist, "packages") + path.sep)) throw new Error("Invalid package output path.");
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  releases.push(release);
  console.log(release.packageId, release.tag, release.language, prepared.files.length + " files", release.sha256);
}

// The offline preview uses three assets captured and independently checked against
// GitHub's published release digests. It is not the scheduled release catalogue.
async function preview() {
  const sources = [
    { packageId: "edgetx-suite", tag: "snapshot/0.3.0", asset: "rfsuite-radio-install-v0.3.0_en.zip", source: "suite.zip", sha256: "7347ab7df186afca1895522366e2ba52a8bfd5e52e22eb46fb8865705169066d", githubAssetId: 771110344 },
    { packageId: "lua-scripts", tag: "release/2.3.0.1", asset: "rotorflight-lua-scripts-2.3.0.1.zip", source: "scripts.zip", sha256: "7d681de14e423dfe052438b10a900f51820d89e8c6ed1af976fb5d89ed93c38c", githubAssetId: 723585850 },
    { packageId: "ethos-suite", tag: "release/2.3.0", asset: "rotorflight-lua-ethos-suite-2.3.0-en.zip", source: "rotorflight-lua-ethos-suite-2.3.0-en.zip", sha256: "494e92dd82f960cb06f2812ff78ab002b5f116a5c5955e5e470e08663516fedb" }
  ];
  for (const { source, ...metadata } of sources) {
    const bytes = await readFile(path.join(root, "packages", source));
    const { version, language } = matchAsset(metadata.packageId, metadata.tag, metadata.asset);
    const release = { ...metadata, version, language, channel: channelForTag(metadata.tag),
      file: "packages/" + metadata.packageId + "/" + metadata.asset, size: bytes.length };
    await publish(release, bytes);
  }
}

async function live() {
  // Only releases with a digest GitHub publishes, as the desktop app requires; newest first.
  const assets = await discoverOfficialAssets({ token, locale, requireDigest: true, retrying });
  discovered = assets;
  const newest = new Map();
  for (const asset of assets) if (!newest.has(asset.packageId + asset.channel)) newest.set(asset.packageId + asset.channel, asset.tag);
  // The newest of every package and channel goes in first, so older releases of one package
  // can never use up the budget another package's newest release needs.
  const ordered = [...assets.filter((a) => newest.get(a.packageId + a.channel) === a.tag),
    ...assets.filter((a) => newest.get(a.packageId + a.channel) !== a.tag)];
  for (const asset of ordered) {
    // Reuse a local output only when it matches the current published digest.
    let bytes;
    if (asset.digest) {
      try {
        const cachedBytes = await readFile(path.join(dist, asset.file));
        if (cachedBytes.length === asset.size && await sha256(cachedBytes) === asset.digest) bytes = cachedBytes;
      } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    const result = bytes ? { bytes, release: asRelease(asset, asset.digest) } : await downloadOfficialAsset(asset, undefined, { retrying });
    // The newest of each channel must fit; older ones are offered when they do.
    await publish(result.release, result.bytes, { optional: newest.get(asset.packageId + asset.channel) !== asset.tag });
  }
  for (const line of skipped) console.log("left out:", line);
}

if (metadataOnly) {
  const assets = await discoverOfficialAssets({ token, locale, requireDigest: true, retrying });
  const catalog = remoteCatalogue(assets);
  await writeFile(path.join(dist, "catalog.json"), JSON.stringify(catalog, null, 2) + "\n");
  console.log("Catalogue:", catalog.releases.length, "official asset digests (metadata only)");
} else {
  if (cached) await preview();
  else await live();
  const catalog = validateCatalog({ format: 1, generatedAt: new Date().toISOString(), packages: Object.values(policies), releases,
    notes: catalogueNotes(discovered, releases) });
  await writeFile(path.join(dist, "catalog.json"), JSON.stringify(catalog, null, 2) + "\n");
  console.log("Catalogue:", catalog.releases.length, "verified assets,", deploymentBytes, "bytes");
}
