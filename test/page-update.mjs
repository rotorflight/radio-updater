import assert from "node:assert/strict";
import { test } from "node:test";
import { PageUpdate } from "../dist/app/page-update.js";

test("a new build is announced only when it replaces one that already controlled the page", () => {
  assert.equal(new PageUpdate(false).controllerChanged(), false, "the first install of the worker is no update");
  const update = new PageUpdate(true);
  assert.equal(update.mayReload(false), false, "nothing to reload before a new build took over");
  assert.equal(update.controllerChanged(), true);
  assert.equal(update.controllerChanged(), false, "announced once");
});

test("a page that started without a worker is told about the worker after the first", () => {
  const update = new PageUpdate(false);
  assert.equal(update.controllerChanged(), false, "the first worker claims the page");
  assert.equal(update.controllerChanged(), true, "the next one is a newer build");
});

test("Reload waits while an action runs", () => {
  const update = new PageUpdate(true);
  update.controllerChanged();
  assert.equal(update.mayReload(true), false);
  assert.equal(update.mayReload(false), true);
});
