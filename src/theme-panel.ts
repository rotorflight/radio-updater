// The dashboard themes: below the packages those on the card, and in a dialog all there are to choose from.
// It is a preview: nothing of it is on the page, and nothing is asked for, until the pilot ticks it under
// "Experimental", a closed fold at the end of the page, there on the EdgeTX tab only. The desktop app's is
// standalone/theme_panel.py.
import type { CardSession, UpdaterService } from "./service.js";
import type { Progress } from "./model.js";
import { language, t } from "./i18n.js";
import { type InstalledTheme, loadThemeIndex, prepareTheme, suiteRelease, type Theme, themeNews, themeOffer, type ThemeIndex, type ThemeOffer, type ThemeQuestion, type ThemeRecord, type ThemeSuite, ThemesChanged } from "./themes.js";
import { versionLabel } from "./selection.js";
import { channelForTag } from "./catalog.js";
import { Cancelled } from "./store.js";

const SWITCH_KEY = "updater.themes";
/** A list older than this says that newer themes may be missing: the page is built every day. */
const OLD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

interface Page {
  service: UpdaterService; base: URL;
  session(): CardSession | null;
  busy(): boolean;
  /** Whether the EdgeTX tab is open. */
  offered(): boolean;
  run(work: (signal: AbortSignal) => Promise<void>): Promise<void>;
  /** An action that only reads; what the last one left in the status bar stays. */
  read(work: () => Promise<void>): Promise<void>;
  /** From here on the running action cannot be cancelled. */
  committed(): void;
  progress(event: Progress): void;
  /** The card is read again and the message stands in the status bar; `state` is the line above it. */
  finished(message: string, state: string): Promise<void>;
  log(message: string): void;
  errorText(error: unknown): string;
}
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = "") => {
  const element = document.createElement(tag); element.className = className; element.textContent = text; return element;
};

/** A theme as it is shown: what the list says about it, and what is on the card. One of them can be missing. */
interface Shown { id: string; name: string; theme: Theme | null; record: InstalledTheme["record"]; offer: ThemeOffer; }

const label = (tag: string) => versionLabel({ version: tag.slice(tag.indexOf("/") + 1), channel: channelForTag(tag) ?? "release" },
  { candidate: t("packages.candidate"), snapshot: t("packages.snapshot") });

export class ThemePanel {
  // Guarded: a page served from an older cached index.html has neither.
  private readonly fold = document.getElementById("experimental");
  private readonly box = document.getElementById("show-themes") as HTMLInputElement | null;
  private readonly panel = document.getElementById("themes");
  private index: ThemeIndex | null = null;
  private failure = "";
  private loading: Promise<void> | null = null;
  /** The themes on the card, null while they have not been read. */
  private installed: Map<string, InstalledTheme> | null = null;
  /** Why they could not be read. */
  private unreadable = "";
  /** The open dialogs: the list, and on top of it the details of a theme. */
  private dialogs: HTMLDialogElement[] = [];

  constructor(private readonly page: Page) {
    if (!this.box) return;
    try { this.box.checked = localStorage.getItem(SWITCH_KEY) === "1"; } catch { this.box.checked = false; }
    this.box.addEventListener("change", () => {
      try { localStorage.setItem(SWITCH_KEY, this.box!.checked ? "1" : "0"); } catch { /* not remembered */ }
      this.forget(); this.index = null; this.failure = ""; // the list and the card are asked for again
      this.show();
    });
  }

  get on(): boolean { return !!this.box?.checked && !!this.panel && !this.page.service.desktop && this.page.offered(); }

  /** After anything the panel depends on has changed: the switch, the tab, the card, the language. */
  show(): void {
    if (this.fold) this.fold.hidden = !this.page.offered() || this.page.service.desktop;
    if (!this.panel) return;
    if (!this.on) { this.close(); this.panel.hidden = true; this.panel.replaceChildren(); return; }
    if (!this.index && !this.failure) void this.load();
    if (!this.installed && !this.unreadable && this.edgetx() && !this.page.busy()) void this.page.read(() => this.readCard());
    this.draw();
  }
  enable(): void {
    if (this.box) this.box.disabled = this.page.busy();
    const actions = this.dialogs.flatMap((dialog) => [...dialog.querySelectorAll<HTMLButtonElement>(".theme-buttons button")]);
    for (const button of [...this.panel?.querySelectorAll("button") ?? [], ...actions]) button.disabled = this.page.busy();
  }
  /** Another card was chosen, or the card is read again. */
  forget(): void { this.installed = null; this.unreadable = ""; this.close(); }
  /** The pilot has asked for the lists again. */
  async refresh(): Promise<void> {
    if (!this.on) return;
    if (this.unreadable) { this.forget(); await this.readCard(); }
    await this.load(); this.draw();
  }

  private edgetx(): boolean { const session = this.page.session(); return session?.card.system === "EdgeTX" && !session.pending; }
  /** Part of an action on the card. A folder that cannot be read ends nothing but this list. */
  async readCard(): Promise<void> {
    if (!this.on || !this.edgetx()) return;
    try { this.installed = await this.page.service.installedThemes(); }
    catch (error) { this.unreadable = t("themes.cardUnreadable", { error: this.page.errorText(error) }); this.page.log(this.unreadable); }
    for (const { folder, record } of this.installed?.values() ?? []) {
      if (record && record.state !== "installed") this.page.log(t("themes.incomplete", { name: record.name || folder }));
    }
    this.draw();
  }
  /** The dialogs show what the old list says, so they close. */
  private load(): Promise<void> {
    this.failure = ""; this.close();
    return this.loading ??= (async () => {
      try {
        this.index = await loadThemeIndex(this.page.base, {
          retrying: (error, attempt, tries) => { if (this.on) this.page.log(t("status.listRetry", { error: this.page.errorText(error), attempt, tries })); },
          resuming: () => { if (!this.on) throw new Error("Switched off meanwhile."); }
        });
        if (this.on) this.page.log(t("themes.count", { count: this.index.themes.length }));
      } catch (error) {
        this.failure = this.on ? this.page.errorText(error) : ""; this.index = null;
        if (this.on) this.page.log(t("themes.failed", { error: this.failure }));
      }
      this.loading = null;
      if (this.on) this.draw();
    })();
  }

  private suite(): ThemeSuite | null {
    return this.index && this.edgetx() ? suiteRelease(this.index, this.page.session()!.card.packages.find((entry) => entry.id === "edgetx-suite")) : null;
  }
  /** Why no theme can be installed on this card, "" when one can. */
  private reason(): string {
    const session = this.page.session();
    if (!session) return t("themes.noCard");
    if (session.pending) return t("reason.pending");
    if (session.card.system !== "EdgeTX") return t("reason.unknownCard");
    if (this.unreadable) return this.unreadable;
    const suite = session.card.packages.find((entry) => entry.id === "edgetx-suite");
    if (!suite) return t("themes.noSuite");
    if (suite.uncertain) return t("themes.uncertainSuite");
    return this.suite() ? "" : t("themes.otherSuite", { version: suite.version ?? t("packages.unknown") });
  }

  /** The themes of the list, then those on the card that the list no longer has. */
  private themes(): Shown[] {
    const listed = this.index?.themes ?? [], installed = this.installed ?? new Map<string, InstalledTheme>(), suite = this.installed ? this.suite() : null;
    const shown = (theme: Theme | null, found: InstalledTheme | null): Shown => {
      const record = found?.record ?? null;
      return { id: theme?.id ?? record!.id, name: theme?.name ?? record!.name, theme, record, offer: themeOffer(theme, suite, found) };
    };
    return [...listed.map((theme) => shown(theme, installed.get(theme.id) ?? null)),
      ...[...installed].filter(([id, found]) => found.record && !listed.some((theme) => theme.id === id)).map(([, found]) => shown(null, found))];
  }

  // ---- on the page: the themes on the card

  private draw(): void {
    const panel = this.panel!;
    panel.hidden = false;
    const head = make("div", "section-head"), title = make("h3", "", t("themes.title")), state = make("span", "muted");
    title.id = "themes-title"; head.append(title, state);
    panel.replaceChildren(head);
    const mine = this.themes().filter((shown) => shown.record), updates = mine.filter(({ offer }) => offer.action === "update");
    if (mine.length) state.textContent = t("themes.onCard", { count: mine.length });
    if (!this.index) {
      panel.append(make("p", "muted", this.failure ? t("themes.failed", { error: this.failure }) : t("themes.loading")));
      if (this.failure) {
        // What is on the card can be removed without the list.
        for (const shown of mine) panel.append(this.row(shown));
        panel.append(this.button("themes.retry", () => { void this.load(); this.draw(); }));
      }
      this.enable();
      return;
    }
    const made = new Date(this.index.generatedAt);
    if (Date.now() - made.getTime() > OLD_AFTER_MS) panel.append(make("p", "theme-note", t("themes.old", { date: made.toLocaleDateString(language()) })));
    // Why none can be installed is of interest only where there is one.
    const line = !this.index.themes.length ? t("themes.empty") : this.reason() || (this.installed && !mine.length ? t("themes.none") : "");
    if (line) panel.append(make("p", "muted", line));
    for (const shown of [...updates, ...mine.filter((one) => !updates.includes(one))]) panel.append(this.row(shown));
    const buttons = make("div", "theme-buttons");
    if (this.index.themes.length) buttons.append(this.button("themes.choose", () => this.choose()));
    if (updates.length > 1) buttons.append(this.button("themes.updateAll", () => this.install(updates), "primary"));
    if (buttons.childNodes.length) panel.append(buttons);
    this.enable();
  }
  /** One line: a press on it opens the details, where a theme can also be removed. */
  private row(shown: Shown): HTMLElement {
    const row = make("div", "theme-row"), open = make("button", "theme-open"), [text, look] = this.state(shown, true);
    row.dataset.theme = shown.id; open.type = "button"; open.addEventListener("click", () => this.details(shown));
    open.append(make("b", "", shown.name), make("span", "muted", this.version(shown)));
    row.append(open);
    if (shown.offer.action === "update") row.append(this.button("themes.update", () => this.install([shown]), "primary"));
    else open.append(make("span", ("theme-state " + look).trim(), text));
    return row;
  }
  /** What is said about a theme on the right of its row, and how it looks. */
  private state({ offer }: Shown, onPage = false): [string, string] {
    switch (offer.state) {
      case "update": return [t("themes.state.update"), "update"];
      case "unfinished": return [t("themes.state.unfinished"), "warn"];
      case "gone": return this.index ? [t("themes.note.gone"), "warn"] : [t("themes.state.installed"), ""];
    }
    if (offer.notes.some((note) => note === "contract" || note === "texts")) return [t("themes.state.incompatible"), "warn"];
    if (offer.state === "new") return ["", ""];
    if (offer.state === "own") return [t("themes.state.own"), ""];
    // Without a published RFSuite on the card nobody has looked for an update.
    return [t(onPage && this.suite() ? "themes.state.current" : "themes.state.installed"), ""];
  }
  private version({ theme, record, offer }: Shown): string {
    if (!record || !theme) return (theme ?? record!).version;
    return offer.state === "update" && record.version !== theme.version ? record.version + " → " + theme.version : record.version;
  }

  // ---- the dialogs: the list, and the details of a theme on top of it

  /** On a phone over the whole window. Each is a dialog of its own, so Escape and a phone's back button close one
   * after the other, and the list is where it was. */
  private dialog(title: string, back = false): HTMLElement {
    const dialog = make("dialog", "theme-dialog"), head = make("div", "theme-head"), heading = make("h2", "", title), body = make("div", "theme-body");
    const close = this.button("themes.close", () => this.close(), "secondary theme-close");
    close.setAttribute("aria-label", close.textContent!); close.textContent = "✕";
    heading.id = "theme-dialog-" + this.dialogs.length; dialog.setAttribute("aria-labelledby", heading.id);
    if (back) { const button = this.button("themes.back", () => dialog.close()); button.prepend("‹ "); head.append(button); }
    head.append(heading, close); dialog.append(head, body); document.body.append(dialog);
    this.dialogs.push(dialog);
    dialog.addEventListener("close", () => {
      dialog.remove(); this.dialogs = this.dialogs.filter((other) => other !== dialog);
      // The row it was opened from may have been drawn anew since.
      if (!this.dialogs.length && document.activeElement === document.body) this.focus(null);
    });
    dialog.showModal();
    return body;
  }
  /** On `target`, else on the button that opens the list. */
  private focus(target: HTMLElement | null): void { (target ?? this.panel?.querySelector<HTMLElement>(".theme-buttons button"))?.focus({ preventScroll: true }); }
  private close(): void { for (const dialog of [...this.dialogs].reverse()) dialog.close(); }
  private choose(): void {
    const body = this.dialog(t("themes.choose"));
    for (const shown of this.themes()) {
      if (!shown.theme) continue;
      const item = make("button", "theme-item"), by = make("span", "theme-by"), [text, look] = this.state(shown), go = make("span", "theme-go", "›");
      item.type = "button"; item.dataset.theme = shown.id; item.addEventListener("click", () => this.details(shown, true));
      go.setAttribute("aria-hidden", "true");
      by.append(...this.publisher(shown.theme));
      item.append(this.picture(shown.theme, 0), make("b", "", shown.name), make("span", ("theme-state " + look).trim(), text), by, go);
      body.append(item);
    }
  }
  private details(shown: Shown, fromList = false): void {
    const { id, name, theme, offer } = shown, suite = this.suite(), body = this.dialog(name, fromList), facts = make("dl", "theme-facts");
    const pair = (list: HTMLElement, term: string, ...values: (string | Node)[]) => { const value = make("dd"); value.append(...values); list.append(make("dt", "", term), value); };
    const fact = (key: string, ...values: (string | Node)[]) => pair(facts, t(key), ...values);
    if (theme) {
      const pictures = make("div", "theme-pictures");
      theme.pictures.forEach((_, at) => {
        const one = make("figure"), phase = t(`themes.phase.${["preflight", "inflight", "postflight"][at]}`);
        one.append(this.picture(theme, at, name + ": " + phase), make("figcaption", "", phase)); pictures.append(one);
      });
      body.append(make("p", "", theme.description), pictures);
      if (theme.about) body.append(make("p", "", theme.about));
      const { since, changes } = themeNews(theme, offer, shown.record);
      if (changes.length) {
        const news = make("dl", "theme-news");
        for (const change of changes) pair(news, change.version, change.text);
        body.append(make("h3", "", since ? t("themes.newSince", { version: since }) : t("themes.new")), news);
      }
      fact("themes.publisher", ...this.publisher(theme));
    }
    fact("themes.version", this.version(shown));
    if (theme) {
      fact("themes.tested", theme.tested.map(label).join(", ")); fact("themes.screens", theme.resolutions.join(", "));
      fact("themes.size", Math.ceil(theme.size / 1024) + " KB");
    }
    body.append(facts);
    const notes = this.notes(shown, suite), tags = make("div", "theme-tags"), buttons = make("div", "theme-buttons");
    if (notes.length) { tags.append(...notes.map((note) => make("span", "theme-tag", note))); body.append(tags); }
    const reason = offer.action || !this.index ? "" : this.reason();
    if (reason) body.append(make("p", "muted", reason));
    if (offer.action) buttons.append(this.button(offer.action === "update" ? "themes.update" : "themes.install", () => this.install([shown]), "primary"));
    if (offer.remove) buttons.append(this.button("themes.remove", () => this.remove(shown)));
    if (buttons.childNodes.length) body.append(buttons);
    this.enable();
  }
  /** Who publishes the theme, and the mark of the ones that Rotorflight maintains. */
  private publisher(theme: Theme): (string | Node)[] {
    const names = theme.maintainers.join(", ");
    if (!theme.maintained) return [names];
    const badge = make("span", "theme-badge"), mark = make("img"); mark.src = new URL("images/favicon-192.png", this.page.base).href; mark.alt = "";
    badge.append(mark, "Rotorflight");
    return [make("span", "", names), " ", badge];
  }
  /** Served beside the page; a picture that cannot be loaded leaves its place empty. */
  private picture(theme: Theme, at: number, alt = ""): HTMLImageElement {
    const image = make("img", "theme-picture"), file = theme.pictures[at]!;
    image.loading = "lazy"; image.alt = alt;
    image.src = new URL(["themes", this.index!.commit, theme.id, "screenshots", file.path].join("/"), this.page.base).href;
    return image;
  }
  private button(text: string, work: () => void, look = "secondary"): HTMLButtonElement {
    const button = make("button", look, t(text)); button.type = "button"; button.addEventListener("click", work); return button;
  }
  private notes({ id, theme, offer }: Shown, suite: ThemeSuite | null): string[] {
    const values = { id, suite: suite ? label(suite.tag) : "" }, first = [];
    if (offer.state === "unfinished") first.push(offer.action ? t("themes.note.unfinished") : t("themes.state.unfinished"));
    if (offer.state === "own") first.push(t("themes.note.own", values));
    if (!theme && this.index) first.push(t("themes.note.gone"));
    return [...first, ...offer.notes.map((key) => t(`themes.note.${key}`, values))];
  }

  // ---- the actions on the card

  /** The question an action starts with, and what it was about for each theme; null when the pilot says no. After a
   * yes the dialogs close: the progress, Cancel and the result are on the page. `stopped` raises after a Cancel. */
  private async agreed(themes: { id: string; name: string; record: ThemeRecord | null }[], text: string, stopped: () => void) {
    const questions: ThemeQuestion[] = [], warnings: string[] = [];
    for (const { id, name, record } of themes) {
      const question = await this.page.service.themeQuestion(id, record);
      questions.push(question);
      if (question?.kind) warnings.push(t(question.kind === "own" ? "themes.confirmOwn" : "themes.confirmChanged", { id, name }));
    }
    stopped();
    if (!window.confirm([...warnings, text].join("\n\n"))) return null;
    this.close();
    stopped();
    return questions;
  }
  /** `work` as an action of the page. The pressed button is disabled while it runs, which takes the focus from it, and may be gone afterwards. */
  private act(work: (signal: AbortSignal) => Promise<void>): void {
    const pressed = document.activeElement as HTMLElement | null;
    void this.page.run(work).then(() => { if (document.activeElement === document.body) this.focus(pressed?.isConnected ? pressed : null); });
  }
  /** Several are asked about once and downloaded before the first is written. They are written one after the other;
   * a failure ends that, and those already written stay. */
  private install(chosen: Shown[]): void {
    const suite = this.suite()!, themes = chosen.map((shown) => shown.theme!), [first] = themes, count = themes.length;
    this.act(async (signal) => {
      const index = this.index!, card = this.page.session()!.label;
      const stopped = () => { if (signal.aborted) throw new Cancelled("Downloading theme", false); };
      const questions = await this.agreed(chosen, count > 1 ? t("themes.confirmAll", { count, card, list: chosen.map((shown) => shown.name + " " + this.version(shown)).join("\n") }) :
        t("themes.confirmInstall", { name: first!.name, version: first!.version, card }), stopped);
      if (!questions) return;
      const files = [];
      try { for (const theme of themes) files.push(await prepareTheme(this.page.base, index, theme, suite, (event) => { this.page.progress(event); stopped(); }, { resuming: stopped })); }
      catch (error) {
        if (!(error instanceof ThemesChanged)) throw error;
        this.index = null; await this.load();
        throw new Error(t("themes.changed"));
      }
      stopped(); this.page.committed();
      for (const [at, theme] of themes.entries()) {
        if (count > 1) this.page.log(theme.name + " " + theme.version);
        await this.page.service.installTheme(index, theme, suite, files[at]!, questions[at]!, (event) => this.page.progress(event));
      }
      await this.page.finished(count > 1 ? t("themes.updated", { count }) : t("themes.installed", { name: first!.name, version: first!.version }), t("status.complete"));
    });
  }
  private remove({ id, name, record }: Shown): void {
    this.act(async (signal) => {
      const questions = await this.agreed([{ id, name, record }], t("themes.confirmRemove", { name, card: this.page.session()!.label }),
        () => { if (signal.aborted) throw new Cancelled("Removing theme", false); });
      if (!questions) return;
      this.page.committed();
      await this.page.service.removeTheme(id, questions[0]!, (event) => this.page.progress(event));
      await this.page.finished(t("themes.removed", { name }), t("themes.done"));
    });
  }
}
