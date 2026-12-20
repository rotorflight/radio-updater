import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const json = async (file) => JSON.parse(await readFile(new URL(file, root), "utf8"));
const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

test("every language has exactly the English keys and placeholders", async () => {
  const en = await json("i18n/en.json");
  const languages = await json("i18n/languages.json");
  assert.equal(languages.en, "English");
  for (const code of Object.keys(languages)) {
    const strings = await json(`i18n/${code}.json`);
    assert.deepEqual(Object.keys(strings).sort(), Object.keys(en).sort(), code + ": keys");
    for (const [key, text] of Object.entries(strings)) assert.equal(placeholders(text), placeholders(en[key]), `${code}: ${key}`);
  }
});

test("every key the page and the desktop app ask for exists", async () => {
  const en = await json("i18n/en.json");
  const sources = ["src/main.ts", "site/index.html", "standalone/app.py", "standalone/development_ui.py"];
  const used = new Set();
  for (const file of sources) {
    const text = await readFile(new URL(file, root), "utf8");
    for (const match of text.matchAll(/(?:\bt\(|data-i18n(?:-placeholder)?=)["']([a-z]+\.[A-Za-z.]+)["']/g)) used.add(match[1]);
  }
  assert.ok(used.size > 50, "the scan found the keys");
  for (const key of used) assert.ok(key in en, "missing key " + key);
  for (const key of ["packages.hintTestOnly", "packages.hintNothing"]) assert.ok(key in en);
});

test("the translation files ship with the page", async () => {
  const files = await readdir(new URL("dist/i18n/", root));
  for (const code of Object.keys(await json("i18n/languages.json"))) assert.ok(files.includes(code + ".json"));
});
