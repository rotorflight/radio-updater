// Diagnostics for card access. Every step that talks to the card goes through traced(): a step
// that takes longer than a few seconds is named in the activity log while it is still running,
// so a page that seems to hang says what it is waiting for. The detailed timings of every step
// are written only while the debug log is switched on.

export type TraceSink = (message: string) => void;

let sink: TraceSink | null = null;
let verbose = false;
let slowAfterMs = 5_000;
let repeatEveryMs = 10_000;

export function setTraceSink(next: TraceSink | null) { sink = next; }
export function setVerbose(on: boolean) { verbose = on; }
export function isVerbose() { return verbose; }
/** For tests: how long a step may run before it is named, and how often it is named again. */
export function setSlowThresholds(firstMs: number, repeatMs: number) { slowAfterMs = firstMs; repeatEveryMs = repeatMs; }

/** A line written always. */
export function note(message: string) { sink?.(message); }
/** A line written only while the debug log is on. */
export function debug(message: string) { if (verbose) sink?.(message); }

const seconds = (since: number) => Math.round((performance.now() - since) / 1000);
const elapsed = (since: number) => Math.round(performance.now() - since) + " ms";
const reason = (error: unknown) => error instanceof DOMException ? error.name : error instanceof Error ? error.message : String(error);

export async function traced<T>(label: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watch = (delay: number) => {
    timer = setTimeout(() => {
      if (!sink) return;
      note("Still waiting: " + label + " (" + seconds(start) + " s)"); watch(repeatEveryMs);
    }, delay);
  };
  if (sink) watch(slowAfterMs);
  try {
    const value = await work();
    debug(label + " | " + elapsed(start));
    return value;
  } catch (error) {
    // A missing file is the normal answer to most probes, not an error.
    if (error instanceof DOMException && error.name === "NotFoundError") debug(label + " | not there after " + elapsed(start));
    else debug(label + " | failed after " + elapsed(start) + ": " + reason(error));
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
