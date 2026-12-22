// Errors that point to the card itself. The updater never repairs a card: the text sends the pilot to
// the operating system's own check. The desktop app has the same rule (standalone/card_fault.py).
import { isFromCard } from "./store.js";
import { SourceMissing } from "./transaction.js";

/** What Chrome reports when the system could not read or write a file it had opened before. */
const refused = ["NotReadableError", "InvalidStateError"];
const readBack = ["File verification failed: ", "Updater state verification failed"];

/** Whether an installation stopped because the card did not give back what was written to it, or
 * refused a file call. The computer's own files, the browser's storage and the network fail with the same
 * errors, so the refusal has to come from the card store (fromCard). `SourceMissing` is no such case: a file is missing there, none was damaged. */
export function mayBeCardFault(error: unknown): boolean {
  if (error instanceof SourceMissing) return false;
  if (error instanceof DOMException) return isFromCard(error) && refused.includes(error.name);
  return error instanceof Error && readBack.some((text) => error.message.startsWith(text));
}
