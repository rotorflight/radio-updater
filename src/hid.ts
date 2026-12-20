// The Ethos updater's HID request: report ID 0, data bytes 0x81 0x69 (USB storage mode).
// WebHID sends the report ID separately from its payload. 0x5740 is seen while a radio
// re-enumerates; it is also ST's generic serial ID, but only HID interfaces are listed here.
export const ethosFilters = [{ vendorId: 0x0483, productId: 0x5750 }, { vendorId: 0x0483, productId: 0x5740 }];
export function canSwitchEthos(): boolean { return typeof navigator.hid?.requestDevice === "function"; }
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
