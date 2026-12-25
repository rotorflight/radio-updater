/** Pauses before the second and the third try of a request, in milliseconds. */
export const retryPauses: readonly number[] = [1_000, 3_000];

export interface RetryOptions {
  /** Called before a lost request is tried again; an error it throws ends it. */
  retrying?: (error: unknown, attempt: number, tries: number) => void;
  /** Called after the pause, right before the next try; an error it throws ends it. */
  resuming?: () => void;
  /** For tests: the pauses between the tries. */
  pauses?: readonly number[];
}

/** What the browser and Node report for a connection that is lost, or for a request that was given up. */
export const connectionLost = (error: unknown) => error instanceof TypeError || error instanceof DOMException;

/** One request that ends when nothing arrives for `silence` milliseconds: `alive` is to be called for every
 * piece. A slow answer that keeps arriving is not cut off. */
export async function limited<T>(silence: number, request: (signal: AbortSignal, alive: () => void) => Promise<T>): Promise<T> {
  const stalled = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const alive = () => { clearTimeout(timer); timer = setTimeout(() => stalled.abort(new DOMException("No data for " + silence / 1000 + " s", "TimeoutError")), silence); };
  alive();
  try { return await request(stalled.signal, alive); } finally { clearTimeout(timer); }
}

/** One request; again after a lost connection only. The browser and Node report that as a TypeError, a
 * request that ran out of time as an abort (a DOMException); an HTTP answer and whatever is wrong with
 * the content are errors of their own and end it at once. `request` starts anew each time, with a time
 * limit of its own. */
export async function tryAgain<T>(request: () => Promise<T>, { retrying, resuming, pauses = retryPauses }: RetryOptions = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await request(); }
    catch (error) {
      if (!connectionLost(error) || attempt > pauses.length) throw error;
      retrying?.(error, attempt + 1, pauses.length + 1);
      await new Promise((resolve) => setTimeout(resolve, pauses[attempt - 1]));
      resuming?.();
    }
  }
}
