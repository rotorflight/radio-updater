// Draws the steps of the running action (steps.ts) into the status bar. It only shows what the run
// reports: an error in here ends the drawing, never the installation, and the plain status line with
// its bar takes over. The desktop app's run_view.py is the same.
import { language, t } from "./i18n.js";
import type { Phase, Progress, RunSummary } from "./model.js";
import { cardState, duration, endRun, endState, enterStep, finishRun, grouped, observe, startRun, type Run, type StepId, type Way } from "./steps.js";
import { debug } from "./trace.js";

/** Drawn at most this often, in milliseconds, however many events arrive. */
const PACE = 100;
const MARKS = { open: "○", running: "▶", done: "✓", failed: "✗", stopped: "■" } as const;
type Line = [key: string, values?: Record<string, string | number>];

export interface RunStart {
  name: string; version: string; way: Way; installed?: boolean; journal?: Phase | null;
  source?: "download" | null; index?: number; count?: number;
}

export class RunView {
  private run: Run | null = null;
  private start: RunStart | null = null;
  private began = false; // whether the current package's run had written to the card
  private startedAt = 0;
  private endedAt: number | null = null;
  private stopping = false;
  private outcome: Line[] = [];
  private timer = 0;
  private dirty = false;
  private drawn = "";
  private second = -1;

  /** A package of the action starts; the time runs on from the first. */
  begin(start: RunStart): void {
    this.safely(() => {
      if (!this.run) { this.startedAt = performance.now(); this.endedAt = null; this.outcome = []; this.stopping = false; }
      this.start = start; this.began = start.way === "resume" || start.way === "discard";
      this.run = startRun(start.way, start);
      if (!this.timer) this.timer = window.setInterval(() => this.safely(() => this.tick()), PACE);
      this.draw();
    });
  }
  enter(step: StepId): void { this.safely(() => { if (this.run) { enterStep(this.run, step); this.dirty = true; } }); }
  progress(event: Progress): void {
    this.safely(() => {
      if (!this.run || this.endedAt !== null) return;
      const before = this.at();
      observe(this.run, event);
      if (event.journal) this.began = true;
      if (event.summary) this.summarise(event.summary);
      // A new step or state of the card is shown at once, a count at the next look.
      if (this.at() !== before) this.draw(); else this.dirty = true;
    });
  }
  /** Not for a discard: that runs to its end. */
  cancelling(): void { this.safely(() => { if (this.run?.way === "discard") return; this.stopping = true; this.draw(); }); }
  done(): void { this.safely(() => { if (this.run) { finishRun(this.run); this.stop(); } }); }
  /** `pending`: the journal's phase as read from the card again, null for none, undefined if unreadable. */
  ended(state: "failed" | "stopped", pending: Phase | null | undefined): void {
    this.safely(() => {
      if (!this.run) return;
      endRun(this.run, state);
      this.outcome.push([endState(pending, this.run.installed, this.began, this.run.checked)]);
      this.stop();
    });
  }
  /** Never throws: an action starts with it. */
  clear(): void {
    this.stopTimer(); this.run = null; this.start = null; this.drawn = "";
    try { this.show(false); } catch (error) { debug("The plain status line could not be shown: " + String(error)); }
  }
  get shown(): boolean { return !!this.run; }
  /** Again in the language chosen now. */
  redraw(): void { this.safely(() => { this.drawn = ""; this.draw(); }); }

  private summarise({ total, counts }: RunSummary): void {
    const about = { name: this.start!.name, version: this.start!.version };
    this.outcome.push(counts ? ["end.installed", { ...about, ...counts }] : ["end.checked", { ...about, total }]);
  }
  private stop(): void { this.endedAt = performance.now(); this.stopping = false; this.stopTimer(); this.draw(); }
  private stopTimer(): void { window.clearInterval(this.timer); this.timer = 0; }
  private safely(work: () => void): void {
    try { work(); }
    catch (error) { debug("The step display failed: " + String(error)); this.clear(); }
  }
  private show(on: boolean): void {
    const box = document.getElementById("run");
    if (box) box.hidden = !on;
    document.getElementById("action-bar")?.classList.toggle("steps", on && !!box);
  }
  private at(): string { return cardState(this.run!) + this.run!.steps.map((step) => step.id + step.state).join(" "); }
  private elapsed(): number { return (this.endedAt ?? performance.now()) - this.startedAt; }
  private tick(): void {
    if (this.dirty) this.draw();
    else if (Math.floor(this.elapsed() / 1000) !== this.second) this.drawTime();
  }
  private drawTime(): void {
    this.second = Math.floor(this.elapsed() / 1000);
    document.getElementById("run-time")!.textContent = t(this.endedAt === null ? "run.elapsed" : "run.took", { time: duration(this.elapsed()) });
  }
  private draw(): void {
    const { run, start } = this, list = document.getElementById("run-steps");
    this.dirty = false;
    if (!run || !start || !list) return; // a page served from an older cached index.html has no steps
    const number = (value: number) => grouped(value, t("number.group"));
    document.getElementById("run-title")!.textContent = [start.name, start.version].join(" ").trim() +
      (start.count && start.count > 1 ? " (" + t("run.package", { index: start.index!, count: start.count }) + ")" : "");
    this.drawTime();
    // The rows are built again only when a step changes; a count changes in place.
    const shape = language() + "|" + run.way + "|" + run.steps.map((step) => step.id + step.state).join(" ");
    if (shape !== this.drawn) {
      this.drawn = shape;
      list.replaceChildren(...run.steps.map((step) => {
        const row = document.createElement("li"), mark = document.createElement("span"), name = document.createElement("span"), note = document.createElement("span");
        row.className = "step " + step.state; row.dataset.step = step.id;
        mark.className = "step-mark"; mark.textContent = MARKS[step.state]; mark.setAttribute("aria-hidden", "true");
        name.className = "step-name"; name.textContent = t("step." + (step.id === "place" && run.way === "direct" ? "write" : step.id));
        note.className = "step-note";
        row.append(mark, name, note);
        if (step.state === "running") { row.setAttribute("aria-current", "step"); row.append(document.createElement("progress")); }
        return row;
      }));
    }
    run.steps.forEach((step, i) => {
      const row = list.children[i]!, active = step.state === "running", ended = step.state === "failed" || step.state === "stopped";
      row.querySelector(".step-note")!.textContent = (active || ended) && step.total ? number(step.done) + " / " + number(step.total) :
        step.id === "compare" && step.state === "done" && run.changed ? t(run.changed.count < run.changed.total ? "step.changed" : "step.changedAll", { count: number(run.changed.count), total: number(run.changed.total) }) : "";
      const bar = row.querySelector("progress");
      if (bar) { bar.hidden = !step.total; bar.max = Math.max(1, step.total); bar.value = step.done; }
    });
    const state = cardState(run), text = document.getElementById("run-state")!;
    text.hidden = this.endedAt !== null;
    text.textContent = this.stopping ? t("action.cancelling") : t("state." + state) +
      (["untouched", "unread", "oldWorks", "notReplaced"].includes(state) ? " " + t("state.canCancel") : "");
    const outcome = document.getElementById("run-outcome")!;
    outcome.hidden = this.endedAt === null || !this.outcome.length;
    outcome.textContent = this.outcome.map(([key, values]) =>
      t(key, Object.fromEntries(Object.entries(values ?? {}).map(([name, value]) => [name, typeof value === "number" ? number(value) : value])))).join("\n");
    this.show(true);
  }
}
