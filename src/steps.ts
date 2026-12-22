// The steps of a run as the pilot sees them, derived from the progress events the run reports. It only
// reads: nothing here can change, stop or delay an installation, and an event it does not know changes
// nothing. The desktop app's steps.py is the same; test/step-cases.json holds both to it.
import type { Phase } from "./model.js";

export type StepId = "download" | "build" | "locate" | "compare" | "prepare" | "place" | "verify" | "finish" | "discard";
/** staged: an installation beside a version that keeps working; direct: onto a card without the package. */
export type Way = "staged" | "direct" | "resume" | "discard";
export type StepState = "open" | "running" | "done" | "failed" | "stopped";
export interface Step { id: StepId; state: StepState; done: number; total: number }
export interface Run {
  way: Way;
  /** Whether the card holds an installed version of the package, as read before the run. */
  installed: boolean;
  /** The phase of the journal on the card, as last reported. */
  journal: Phase | null;
  /** Whether this run has reported that phase itself; until then it is the one read before the run. */
  read: boolean;
  /** Whether this run has read the installed files itself: a journal that says "complete" is no proof. */
  checked: boolean;
  steps: Step[];
  /** From the comparison: files that have to be written, of all; the final check may add some of the same size. */
  changed: { count: number; total: number } | null;
}
export type CardState = "untouched" | "unread" | "oldWorks" | "notReplaced" | "incomplete" | "checking" | "finished" | "discard";

const ORDER: readonly StepId[] = ["download", "build", "locate", "compare", "prepare", "place", "verify", "finish", "discard"];
const PHASES: Readonly<Record<string, StepId>> = {
  "Downloading selected source commit": "build",
  "Building development package": "build",
  "Development package verified": "build",
  "Checking the card": "compare",
  "Checking archive": "compare",
  "Comparing with the card": "compare",
  "Unchanged files": "compare",
  "Checking free space": "compare",
  "Verifying staging": "locate",
  "Staging package": "prepare",
  "Checking allocation": "place",
  "Removing obsolete package files": "place",
  "Installing code and resources": "place",
  "Verifying code and resources": "verify",
  "Restoring entry files": "finish",
  "Verifying installation": "finish",
  "Removing temporary files": "finish",
  "Installation complete": "finish"
};
/** The phases whose count is one of files; the others count bytes, or nothing worth showing. */
const COUNTED: ReadonlySet<string> = new Set(["Comparing with the card", "Verifying staging", "Staging package", "Removing obsolete package files",
  "Installing code and resources", "Verifying code and resources", "Restoring entry files", "Verifying installation", "Removing temporary files"]);

const step = (id: StepId): Step => ({ id, state: "open", done: 0, total: 0 });

/** `source`: where the package comes from, if that is part of the run; `journal`: for a Resume, the
 * phase it starts from. The list is what the run is expected to do; the events correct it. */
export function startRun(way: Way, { installed = false, journal = null, source = null }:
    { installed?: boolean; journal?: Phase | null; source?: "download" | "build" | null } = {}): Run {
  const ids: StepId[] = way === "discard" ? ["discard"] :
    way === "direct" ? ["compare", "place", "verify", "finish"] :
    way === "staged" ? ["compare", "prepare", "place", "verify", "finish"] :
    journal === "complete" ? ["locate", "finish"] :
    journal === "staging" ? ["locate", "prepare", "place", "verify", "finish"] : ["locate", "place", "verify", "finish"];
  return { way, installed, journal, read: false, checked: false, steps: [...(source ? [source] : []), ...ids].map(step), changed: null };
}

/** The run is at this step now: those before it are done, those after it are still to come. */
export function enterStep(run: Run, id: StepId): Step {
  let at = run.steps.findIndex((entry) => entry.id === id);
  if (at < 0) {
    at = run.steps.findIndex((entry) => ORDER.indexOf(entry.id) > ORDER.indexOf(id));
    if (at < 0) at = run.steps.length;
    run.steps.splice(at, 0, step(id));
  }
  const current = run.steps[at]!;
  if (current.state !== "running") { current.done = 0; current.total = 0; }
  run.steps.forEach((entry, i) => { entry.state = i < at ? "done" : i === at ? "running" : "open"; });
  return current;
}

export function observe(run: Run, event: { phase: string; done: number; total: number; journal?: Phase | null }): void {
  const mapped = Object.hasOwn(PHASES, event.phase) ? PHASES[event.phase]! : null;
  if (!mapped) return;
  if (event.journal !== undefined) { run.journal = event.journal; run.read = true; }
  // Reported only after the last check, except by a discard, which checks nothing.
  if (run.way !== "discard" && (event.phase === "Removing temporary files" || event.phase === "Installation complete")) run.checked = true;
  const id = run.way === "discard" ? "discard" : run.way === "resume" && mapped === "compare" ? "locate" : mapped;
  // Nothing was prepared: the files are written straight to their place.
  if (id === "place" && run.steps.some((entry) => entry.id === "prepare" && entry.state === "open")) {
    run.steps = run.steps.filter((entry) => entry.id !== "prepare");
    if (run.way === "staged") run.way = "direct";
  }
  if (id === "prepare" && run.way === "direct") run.way = "staged";
  const current = enterStep(run, id);
  if (event.phase === "Unchanged files") run.changed = { count: event.total - event.done, total: event.total };
  current.done = COUNTED.has(event.phase) ? event.done : 0;
  current.total = COUNTED.has(event.phase) ? event.total : 0;
  if (event.phase === "Installation complete") finishRun(run);
}

export function finishRun(run: Run): void { for (const entry of run.steps) entry.state = "done"; }
/** The step the run was at is the one it failed or was cancelled at. */
export function endRun(run: Run, state: "failed" | "stopped"): void {
  const current = run.steps.find((entry) => entry.state === "running") ?? run.steps.find((entry) => entry.state === "open");
  if (current) current.state = state;
}

/** What is on the card while the run goes on, from the journal it reports. From the step that replaces
 * the files the software counts as incomplete, also in the moments before the first file is touched. */
export function cardState(run: Run): CardState {
  if (run.way === "discard") return "discard";
  if (run.journal === "complete") return run.checked ? "finished" : "checking";
  const placing = run.steps.some((entry) => entry.id === "place" && entry.state === "running");
  if (run.journal === "applying" || (run.journal && placing)) return "incomplete";
  if (!run.journal) return "untouched";
  if (run.way === "resume" && !run.read) return "unread";
  return run.installed ? "oldWorks" : "notReplaced";
}
/** After a run that failed or was cancelled, from the journal read from the card again: `null` when it
 * holds none, `undefined` when the card could not be read. `began`: the run had written to the card;
 * `checked`: see Run. */
export function endState(pending: Phase | null | undefined, installed: boolean, began: boolean, checked: boolean): string {
  if (pending === undefined) return "end.unreadable";
  if (pending === null) return began ? "end.none" : "end.untouched";
  if (pending === "applying") return "end.incomplete";
  if (pending === "complete") return checked ? "end.finished" : "end.unchecked";
  return installed ? "end.oldWorks" : "end.notReplaced";
}

/** 1:05, 1:02:03 */
export function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000)), two = (value: number) => String(value).padStart(2, "0");
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? minutes + ":" + two(seconds % 60) : Math.floor(minutes / 60) + ":" + two(minutes % 60) + ":" + two(seconds % 60);
}
/** 1769 as 1,769 or 1.769 (i18n: number.group). */
export const grouped = (value: number, separator: string): string => String(value).replace(/\B(?=(\d{3})+$)/g, separator);
