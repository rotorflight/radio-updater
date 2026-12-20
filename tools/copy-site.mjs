import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { releaseTag, versionInfo } from "./version.mjs";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dist = path.join(root, "dist");
await mkdir(dist, { recursive: true });
await cp(path.join(root, "site"), dist, { recursive: true });
// The translations the page and the desktop app share.
await cp(path.join(root, "i18n"), path.join(dist, "i18n"), { recursive: true });
// The page and the desktop app show the same label; both take it from here.
const info = versionInfo(releaseTag());
await writeFile(path.join(dist, "version.json"), JSON.stringify(info, null, 2) + "\n");
const page = path.join(dist, "index.html");
const html = await readFile(page, "utf8");
if (!html.includes("__UPDATER_VERSION__")) throw new Error("site/index.html has no version placeholder.");
await writeFile(page, html.replaceAll("__UPDATER_VERSION__", info.label));
// The service worker caches exactly this build's page files, under this build's label.
const app = (await readdir(path.join(dist, "app"))).filter((name) => name.endsWith(".js")).sort().map((name) => "./app/" + name);
const shell = ["./", "./index.html", "./style.css", "./manifest.webmanifest", "./version.json",
  "./images/favicon-192.png", "./images/favicon-512.png", "./images/apple-touch-icon.png", ...app,
  ...(await readdir(path.join(dist, "i18n"))).filter((name) => name.endsWith(".json")).sort().map((name) => "./i18n/" + name)];
const worker = path.join(dist, "service-worker.js");
const source = await readFile(worker, "utf8");
if (!source.includes("__APP_SHELL__") || !source.includes("__UPDATER_VERSION__")) throw new Error("site/service-worker.js has no build placeholders.");
await writeFile(worker, source.replace("__APP_SHELL__", JSON.stringify(shell)).replaceAll("__UPDATER_VERSION__", info.label + "-" + (info.commit || "unknown")));
