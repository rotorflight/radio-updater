// The existing Ethos updater writes HID report ID 0, data bytes 0x81 0x69.
// WebHID sends the report ID separately from its payload.
export const ethosFilter = { vendorId: 0x0483, productId: 0x5750 };
export function canSwitchEthos(): boolean { return typeof navigator.hid?.requestDevice === "function"; }
export async function switchEthosToStorage(): Promise<boolean> {
  if (!canSwitchEthos()) throw new Error("Switch the radio to USB storage mode on the device.");
  const devices = await navigator.hid.requestDevice({ filters: [ethosFilter] });
  const device = devices.find((candidate) => candidate.vendorId === ethosFilter.vendorId && candidate.productId === ethosFilter.productId);
  if (!device) return false;
  await device.open();
  try { await device.sendReport(0, new Uint8Array([0x81, 0x69])); }
  finally { if (device.opened) await device.close().catch(() => {}); }
  return true;
}
