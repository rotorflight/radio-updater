import type { CardInfo, CardStore, InstalledPackage } from "./model.js";
import { key } from "./paths.js";
import { readText } from "./store.js";

const edgetxFolders = ["IMAGES", "LOGS", "MODELS", "RADIO", "SCREENSHOTS", "SOUNDS", "TEMPLATES", "THEMES", "WIDGETS"];
/** Where an EdgeTX suite keeps its core, newest layout first; each has lib/version.lua. */
export const coreLayouts = ["SCRIPTS/RFSUITE/core", "SCRIPTS/TOOLS/rfsuite-core", "SCRIPTS/TOOLS/rfsuite"];
const pick = (text: string | null, pattern: RegExp): string | null => text?.match(pattern)?.[1] ?? null;
function version(text: string | null, patterns: RegExp[]): string | null {
  const parts = patterns.map((pattern) => pick(text, pattern));
  return parts.every((part) => part !== null) ? parts.join(".") : null;
}

// The version a package names in its own files, read the same way from a card and from a ZIP.
/** RFSuite for EdgeTX: `<layout>/lib/version.lua` (M.MAJOR, M.MINOR, M.PATCH). */
export const suiteVersion = (versionLua: string | null) =>
  version(versionLua, [/M\.MAJOR\s*=\s*(\d+)/, /M\.MINOR\s*=\s*(\d+)/, /M\.PATCH\s*=\s*(\d+)/]);
/** RFSuite for Ethos: scripts/rfsuite/main.lua (major, minor, revision and an optional suffix).
 * The published releases write the whole version into the suffix (suffix = "2.3.1-20260908"
 * beside revision = 0); a suffix that is a version of its own is the version. */
export function ethosVersion(mainLua: string | null): { version: string | null; suffix: string | null } {
  const plain = version(mainLua, [/\bmajor\s*=\s*(\d+)/, /\bminor\s*=\s*(\d+)/, /\brevision\s*=\s*(\d+)/]);
  const suffix = pick(mainLua, /\bsuffix\s*=\s*"([^"]*)"/);
  if (plain && suffix && /^\d+\.\d+/.test(suffix)) return { version: suffix, suffix };
  return { version: plain ? plain + (suffix ? (suffix.startsWith("-") ? suffix : "-" + suffix) : "") : null, suffix };
}
/** Rotorflight Lua Scripts: SCRIPTS/RF2/rf2.lua (luaVersion). */
export const scriptsVersion = (rf2Lua: string | null) => pick(rf2Lua, /luaVersion\s*=\s*"([^"]+)"/);
async function has(store: CardStore, path: string, kind: "file" | "directory"): Promise<boolean> {
  return await store.kind(path) === kind;
}
export async function recognise(store: CardStore): Promise<CardInfo> {
  const radioYml = await readText(store, "RADIO/radio.yml");
  let hints = 0;
  for (const folder of edgetxFolders) if (await has(store, folder, "directory")) hints++;
  const scripts = await has(store, "SCRIPTS", "directory");
  let marker = false;
  for (const name of ["radio.bin", "radio.cpuid", "sdcard.cpuid", "flash.cpuid"]) {
    if (await has(store, name, "file")) marker = true;
  }
  const ethos = marker && (scripts || (await has(store, "radio.bin", "file") &&
    (await has(store, "models", "directory") || await has(store, "bitmaps", "directory"))));
  const result: CardInfo = {
    system: radioYml !== null ? "EdgeTX" : ethos ? "Ethos" : scripts && hints >= 3 ? "EdgeTX" : "unknown",
    board: pick(radioYml, /^board:\s*["']?([\w-]+)/m),
    firmware: pick(radioYml, /^semver:[ \t]*["']?([0-9A-Za-z_.+-]+)/m),
    packages: [], leftovers: [],
    storage: await has(store, "sdcard.cpuid", "file") ? "sdcard" : await has(store, "radio.cpuid", "file") ? "radio" :
      await has(store, "flash.cpuid", "file") ? "flash" : null,
    firmwareDrive: radioYml === null && await has(store, "INFO_UF2.TXT", "file"),
    scripts
  };

  if (result.system === "EdgeTX") {
    const entry = await readText(store, "SCRIPTS/TOOLS/rfsuite.lua");
    const layouts: InstalledPackage[] = [];
    for (const layout of coreLayouts) {
      const info = await readText(store, layout + "/lib/version.lua");
      if (info === null) {
        if (await has(store, layout, "directory")) result.leftovers.push(layout);
        continue;
      }
      layouts.push({ id: "edgetx-suite", layout,
        version: suiteVersion(info),
        language: pick(await readText(store, layout + "/lib/system_locale.lua"), /local BAKED\s*=\s*"([\w-]+)"/),
        build: (await readText(store, layout + "/build.txt"))?.trim() || null });
    }
    const active = layouts.find((installed) => entry?.toLowerCase().includes(key(installed.layout!))) ?? layouts[0];
    if (active) {
      result.packages.push(active);
      for (const inactive of layouts) if (inactive !== active) result.leftovers.push(inactive.layout!);
    }
    const rf2 = await readText(store, "SCRIPTS/RF2/rf2.lua");
    if (rf2 !== null) result.packages.push({ id: "lua-scripts", version: scriptsVersion(rf2), language: "all", build: null });
    else if (await has(store, "SCRIPTS/RF2", "directory")) result.leftovers.push("SCRIPTS/RF2");
  } else if (result.system === "Ethos") {
    const layout = "scripts/rfsuite";
    const main = await readText(store, layout + "/main.lua");
    if (main !== null) {
      const { version: installedVersion, suffix } = ethosVersion(main);
      const locales = (await store.list(layout + "/audio")).filter((entry) => entry.kind === "directory" &&
        /^[a-z]{2}(?:-[a-z]{2})?$/.test(entry.name));
      result.packages.push({ id: "ethos-suite", layout, version: installedVersion,
        language: locales.length === 1 ? locales[0].name : null, build: suffix || null });
    } else if (await has(store, layout, "directory")) result.leftovers.push(layout);
  }
  return result;
}
