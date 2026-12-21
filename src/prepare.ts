import type { PreparedPackage, Release } from "./model.js";
import { assertArchive, validateRelease } from "./catalog.js";
import { decoder, sha256 } from "./hash.js";
import { checkUniquePaths, key, validPath } from "./paths.js";
import { policyFor, protectedPath, validatePackagePaths } from "./policies.js";
import { readZip } from "./zip.js";
import { debug } from "./trace.js";

/** The one folder of an Ethos ZIP that holds main.lua: the ZIP root, rfsuite/ or scripts/rfsuite/. */
export function ethosRoot(names: ReadonlySet<string>): string {
  const roots = ["", "rfsuite/", "scripts/rfsuite/"].filter((dir) => names.has(dir + "main.lua"));
  if (roots.length !== 1) throw new Error("Ethos ZIP must contain a single recognised package root.");
  return roots[0];
}

export async function preparePackage(selection: Release, bytes: Uint8Array): Promise<PreparedPackage> {
  const release = validateRelease(selection);
  const policy = policyFor(release.packageId);
  await assertArchive(release, bytes);
  const entries = readZip(bytes);
  let prefix = "";
  if (policy.id === "ethos-suite") {
    prefix = ethosRoot(new Set(entries.map((entry) => key(entry.name))));
    const manifest = entries.find((entry) => key(entry.name) === prefix + "ethos_lua_manifest.json");
    if (manifest) {
      const metadata = JSON.parse(decoder.decode(await manifest.data()));
      if (metadata.manifestVersion !== 1 || metadata.key !== "org.rotorflight.ethos-suite" ||
          metadata.folder !== "rfsuite" || !Array.isArray(metadata.files) || (metadata.files.length !== 1 || metadata.files[0] !== "**")) {
        throw new Error("Unsupported Ethos package manifest.");
      }
    }
  }
  let protectedCount = 0;
  const selected = entries.flatMap((entry) => {
    let path = entry.name;
    if (policy.id === "ethos-suite") {
      if (!key(path).startsWith(prefix)) throw new Error("Files outside the Ethos package root.");
      path = "scripts/rfsuite/" + path.slice(prefix.length);
    }
    validPath(path);
    if (protectedPath(policy, path)) { protectedCount++; return []; }
    return [{ entry, path }];
  });
  const paths = selected.map(({ path }) => path);
  checkUniquePaths(paths);
  validatePackagePaths(policy, paths);
  const files = [];
  for (const { entry, path } of selected) {
    const bytes = await entry.data();
    files.push({ path, size: bytes.length, sha256: await sha256(bytes), bytes });
  }
  debug("Unpacked " + files.length + " files; package layout checked (" + policy.id + ")");
  return { release, files, protectedCount };
}
