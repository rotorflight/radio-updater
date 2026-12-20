// The Ethos updater's HID request: report ID 0, data bytes 0x81 0x69 (USB storage mode).
// WebHID sends the report ID separately from its payload. 0x5740 is seen while a radio
// re-enumerates; it is also ST's generic serial ID, but only HID interfaces are listed here.
export const ethosFilters = [{ vendorId: 0x0483, productId: 0x5750 }, { vendorId: 0x0483, productId: 0x5740 }];
export function canSwitchEthos(): boolean { return typeof navigator.hid?.requestDevice === "function"; }
const isEthos = (d: HIDDevice) => ethosFilters.some((f) => f.vendorId === d.vendorId && f.productId === d.productId);

/** "debug" when an Ethos radio this page may already use is on USB in its debug mode; null when
 *  the page cannot tell (no permission yet, or the radio is in storage mode or unplugged). */
export async function ethosUsbState(): Promise<"debug" | null> {
  if (!canSwitchEthos() || typeof navigator.hid.getDevices !== "function") return null;
  return (await navigator.hid.getDevices()).some(isEthos) ? "debug" : null;
}

/** Calls back when an Ethos radio's HID device comes (debug mode) or goes (it switched). */
export function watchEthos(changed: (state: "debug" | "left") => void) {
  if (!canSwitchEthos() || typeof navigator.hid.addEventListener !== "function") return;
  navigator.hid.addEventListener("connect", (event) => { if (isEthos(event.device)) changed("debug"); });
  navigator.hid.addEventListener("disconnect", (event) => { if (isEthos(event.device)) changed("left"); });
}
export async function switchEthosToStorage(): Promise<boolean> {
  if (!canSwitchEthos()) throw new Error("Switch the radio to USB storage mode on the device.");
  const devices = await navigator.hid.requestDevice({ filters: ethosFilters });
  const device = devices.find((d) => ethosFilters.some((f) => f.vendorId === d.vendorId && f.productId === d.productId));
  if (!device) return false;
  await device.open();
  try { await device.sendReport(0, new Uint8Array([0x81, 0x69])); }
  finally { if (device.opened) await device.close().catch(() => {}); }
  return true;
}
