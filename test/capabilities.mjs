import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilities } from "../dist/app/capabilities.js";

const env = (over = {}) => ({ isSecureContext: true, showDirectoryPicker: true, hid: true, serviceWorker: true, installPrompt: true, android: false, ...over });
const map = (list) => Object.fromEntries(list.map((c) => [c.id, c.available]));

test("a desktop Chromium has everything", () => {
  assert.deepEqual(map(capabilities(env())), { secure: true, cardAccess: true, ethosSwitch: true, offline: true, installable: true });
});

test("Chrome on Android: card access without USB HID", () => {
  assert.deepEqual(map(capabilities(env({ hid: false, android: true }))), { secure: true, cardAccess: true, ethosSwitch: false, offline: true, installable: true });
});

test("Firefox or Safari: no folder access and no HID", () => {
  const caps = map(capabilities(env({ showDirectoryPicker: false, hid: false, installPrompt: false })));
  assert.equal(caps.cardAccess, false);
  assert.equal(caps.ethosSwitch, false);
  assert.equal(caps.installable, false);
  assert.equal(caps.offline, true);
});

test("without HTTPS nothing that needs it is offered", () => {
  const caps = map(capabilities(env({ isSecureContext: false })));
  assert.ok(Object.values(caps).every((value) => value === false));
});
