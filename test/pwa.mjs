import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { test } from "node:test";

const dist = new URL("../dist/", import.meta.url);

test("the web app manifest names icons that exist", async () => {
  const manifest = JSON.parse(await readFile(new URL("manifest.webmanifest", dist), "utf8"));
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192") && manifest.icons.some((icon) => icon.sizes === "512x512"));
  for (const icon of manifest.icons) await access(new URL(icon.src, dist));
});

test("the service worker is stamped and caches only files of this build", async () => {
  const worker = await readFile(new URL("service-worker.js", dist), "utf8");
  assert.ok(!worker.includes("__APP_SHELL__") && !worker.includes("__UPDATER_VERSION__"));
  const version = JSON.parse(await readFile(new URL("version.json", dist), "utf8"));
  assert.ok(worker.includes(version.label + "-" + (version.commit || "unknown")));
  const shell = JSON.parse(/const APP_SHELL = (\[.*\]);/.exec(worker)[1]);
  assert.ok(shell.includes("./app/main.js"));
  for (const file of shell.filter((entry) => entry !== "./")) await access(new URL(file, dist));
});
