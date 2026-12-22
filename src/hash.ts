export const encoder = new TextEncoder();
export const decoder = new TextDecoder("utf-8", { fatal: true });
export function arrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}
/** The pilot's own ZIP. If the computer cannot read it, that is an error of this file and never one of
 * the card (card-fault.ts goes by the browser's error names). */
export async function readOwnZip(file: Blob): Promise<Uint8Array> {
  try { return new Uint8Array(await file.arrayBuffer()); }
  catch (error) { throw new Error(error instanceof Error ? error.message : String(error)); }
}
export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", arrayBuffer(bytes)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
// A checksum as GitHub shows it ("sha256:<hex>", its copy button keeps the prefix), any case, with
// stray spaces, reads as the bare lower-case hex; anything else is returned as given and refused later.
export const normaliseHash = (value: string): string => value.trim().replace(/^sha256:\s*/i, "").replace(/\s+/g, "").toLowerCase();
