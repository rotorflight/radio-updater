import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { releaseTag, versionInfo } from "./version.mjs";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, "dist");
await mkdir(dist, { recursive: true });
await cp(path.join(root, "site"), dist, { recursive: true });
// The page and the desktop app show the same label; both take it from here.
const info = versionInfo(releaseTag());
await writeFile(path.join(dist, "version.json"), JSON.stringify(info, null, 2) + "\n");
const page = path.join(dist, "index.html");
const html = await readFile(page, "utf8");
if (!html.includes("__UPDATER_VERSION__")) throw new Error("site/index.html has no version placeholder.");
await writeFile(page, html.replaceAll("__UPDATER_VERSION__", info.label));
