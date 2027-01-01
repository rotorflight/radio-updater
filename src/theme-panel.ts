// The dashboard themes, right below their suite, one panel for each of the two: those the updater installed and those that
// are chosen, each with a tick like a package. The others of the list are in a dialog, and in another what there is to know
// about one. The button that installs the packages installs the ticked themes behind them (main.ts). The list
// comes beside the catalogue and nothing waits for it. The desktop app's is standalone/theme_panel.py.
import type { CardSession, UpdaterService } from "./service.js";
import type { Progress } from "./model.js";
import { language, t } from "./i18n.js";
import { type InstalledTheme, loadThemeIndex, neededRelease, prepareTheme, suiteRelease, type Theme, suiteOnCard, themeNews, themeOffer, themePlace, themeTexts, type ThemeIndex, type ThemeOffer, type ThemeQuestion, type ThemeSuite, type ThemeSystem, ThemesChanged, themeWarnings } from "./themes.js";
import { versionLabel } from "./selection.js";
import { channelForTag } from "./catalog.js";
import { Cancelled } from "./store.js";
import { policyFor } from "./policies.js";
import { debug } from "./trace.js";

/** A list older than this says that newer themes may be missing: the page is built every day. */
const OLD_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

interface Page {
  service: UpdaterService; base: URL;
  session(): CardSession | null;
  busy(): boolean;
  /** The release of RFSuite that is ticked, null where it is not. */
  planned(): { tag: string; version: string; language: string } | null;
  /** What can be installed may have changed. */
  chosen(): void;
  run(work: (signal: AbortSignal) => Promise<void>): Promise<void>;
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

/** The installation of the ticked themes: `names` those the pilot is asked about, `left` those a Cancel left out, `failed` a sentence for each that is not installed. */
export interface ThemeRun { names: string[]; warnings: string[]; failed: string[]; done: string[]; left: string[]; install: () => Promise<void> }

/** A theme as it is shown: what the list says about it, and what is on the card. One of them can be missing. */
interface Shown { id: string; name: string; theme: Theme | null; record: InstalledTheme["record"]; offer: ThemeOffer; }

const label = (tag: string) => versionLabel({ version: tag.slice(tag.indexOf("/") + 1), channel: channelForTag(tag) ?? "release" },
  { candidate: t("packages.candidate"), snapshot: t("packages.snapshot") });

export class ThemePanel {
  /** Where it stands, and whether, is the package list's to say. */
  readonly panel = make("section", "themes");
  private index: ThemeIndex | null = null;
  private failure = "";
  private loading = false;
  /** The open dialogs, one above the other: the further themes, the details of a theme. */
  private readonly dialogs: HTMLDialogElement[] = [];
  /** Where the further themes are shown while their dialog is open. */
  private further: HTMLElement | null = null;
  /** The ticks the pilot set or took away, until another card is chosen or the theme is removed. */
  private readonly ticks = new Map<string, boolean>();
  /** The suite the panel was drawn for, and why it can take no theme. */
  private drawnFor = "";

  constructor(readonly system: ThemeSystem, private readonly page: Page) {
    this.panel.id = "themes"; // one of them is on the page, below the suite of the open tab
    this.panel.setAttribute("aria-labelledby", "themes-title");
  }

  enable(): void {
    if (this.drawnFor !== this.standing()) { this.draw(); return; } // another suite is ticked
    for (const control of [...this.panel.querySelectorAll<HTMLButtonElement | HTMLInputElement>("button, input"), ...this.dialogs.flatMap((dialog) => [...dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement>(".theme-buttons button, .theme-row input")])]) control.disabled = this.page.busy() || !!control.dataset.locked;
  }
  /** The card was read again, `chosen`: another one. */
  cardRead(chosen = false): void {
    if (chosen) this.ticks.clear();
    this.close();
    const themes = this.page.session()?.themes;
    if (this.cardReady() && themes && !(themes instanceof Map)) this.say(this.unreadable);
    for (const { folder, record } of this.installed.values()) if (record && record.state !== "installed") this.page.log(t("themes.incomplete", { name: record.name || folder }));
  }

  private get installed(): Map<string, InstalledTheme> { const themes = this.cardReady() && this.page.session()!.themes; return themes instanceof Map ? themes : new Map(); }
  /** Why the themes on the card could not be read. */
  private get unreadable(): string { const themes = this.cardReady() && this.page.session()!.themes; return !themes || themes instanceof Map ? "" : t("themes.cardUnreadable", { error: this.page.errorText(themes.error) }); }
  private cardReady(): boolean { const session = this.page.session(); return session?.card.system === this.system.name && !session.pending; }
  /** Pilots do not know of these themes yet, there is none that a published suite can show, none for the development build on the card, and none on the card. */
  private get silent(): boolean {
    const suite = this.suite();
    return !(suite?.tag === null && this.index!.themes.some((theme) => themeTexts(this.index!, theme, suite))) && !this.system.announced && ![...this.installed.values()].some(({ record }) => record) && !this.index?.themes.some((theme) => this.index!.suites.some(({ tag, contract }) => contract >= theme.contract && theme.suites[tag]?.texts));
  }
  /** In the activity log, or in the debug log alone. */
  private say(line: string): void { if (this.silent) debug(line); else this.page.log(line); }
  /** Asked for with the catalogue; nothing waits for it, and without it a line stands in its place. */
  async load(): Promise<void> {
    if (this.loading) return;
    this.loading = true; this.failure = ""; this.index = null;
    this.close(); this.draw(); // a dialog shows what the old list says
    try {
      this.index = await loadThemeIndex(this.system, this.page.base, { retrying: (error, attempt, tries) => this.say(t("status.listRetry", { error: this.page.errorText(error), attempt, tries })) });
      this.say(t("themes.count", { count: this.index.themes.length }));
    } catch (error) {
      this.failure = this.page.errorText(error);
      this.say(t("themes.failed", { error: this.failure }));
    }
    this.loading = false;
    this.draw(); this.page.chosen(); // an update is ticked
  }

  /** The suite the themes are for: the one that is ticked, else the one on the card. */
  private suite(): ThemeSuite | null {
    if (!this.index || !this.cardReady() || this.unreadable) return null;
    const planned = this.page.planned(), found = planned && this.index.suites.find((suite) => suite.tag === planned.tag);
    return planned ? found ? { ...found, language: planned.language } : null : suiteRelease(this.index, suiteOnCard(this.system, this.page.session()!.card));
  }
  /** Why no theme can be installed on this card, "" when one can. */
  private reason(): string {
    const session = this.page.session();
    if (!session) return t("themes.noCard");
    if (session.pending) return t("reason.pending");
    if (session.card.system !== this.system.name) return t("reason.unknownCard");
    if (this.unreadable) return this.unreadable;
    const suite = suiteOnCard(this.system, session.card), planned = this.page.planned();
    if (!planned && !suite) return t("themes.noSuite", { suite: policyFor(this.system.suite).name });
    if (!planned && suite!.uncertain) return t("themes.uncertainSuite");
    const found = this.suite(), version = (planned ?? suite!).version ?? t("packages.unknown");
    return !found ? t("themes.otherSuite", { version }) : found.contract ? "" : t("themes.oldSuite", { version });
  }

  private standing(): string { return JSON.stringify([this.suite(), this.index ? this.reason() : ""]); } // which is not said without the list

  /** The themes of the list, then those on the card that the list no longer has. */
  private themes(): Shown[] {
    const listed = this.index?.themes ?? [], installed = this.installed, suite = this.suite();
    const shown = (theme: Theme | null, found: InstalledTheme | null): Shown => {
      const record = found?.record ?? null;
      return { id: theme?.id ?? record!.id, name: theme?.name ?? record!.name, theme, record, offer: themeOffer(this.index, theme, suite, found) };
    };
    return [...listed.map((theme) => shown(theme, installed.get(theme.id) ?? null)),
      ...[...installed].filter(([id, found]) => found.record && !listed.some((theme) => theme.id === id)).map(([, found]) => shown(null, found))];
  }

  // ---- on the page

  draw(): void {
    const now = this.standing();
    if (this.drawnFor !== now) this.close(); // what is open was offered for another suite
    this.drawnFor = now;
    this.redrawn(this.panel, () => this.drawPanel());
    if (this.further) this.redrawn(this.further, () => this.drawFurther());
  }
  /** Draws a part anew, and the focus goes back to where it was; where that is gone, to the button for further themes. */
  private redrawn(part: HTMLElement, work: () => void): void {
    const at = document.activeElement, focus = part.contains(at) ? at!.closest<HTMLElement>("[data-focus]")?.dataset.focus : undefined;
    work(); this.enable();
    if (focus) (part.querySelector<HTMLElement>(`[data-focus="${focus}"]`) ?? part.querySelector<HTMLElement>('[data-focus="add"]'))?.focus({ preventScroll: true });
  }
  private place({ id, offer }: Shown): ReturnType<typeof themePlace> { return themePlace(offer, this.ticks.get(id)); }
  private drawPanel(): void {
    const panel = this.panel, title = make("h3", "", t("themes.title")), list = make("div", "theme-list");
    const below = this.themes().filter((shown) => this.place(shown).below), shown = [...below.filter(({ record }) => record), ...below.filter(({ record }) => !record)];
    title.id = "themes-title"; panel.replaceChildren(title);
    panel.ariaBusy = String(this.loading);
    if (panel.hidden = this.silent) return;
    const line = (text: string, look = "muted") => { if (text) panel.append(make("p", look, text)); };
    if (this.system.experimental || this.suite()?.tag === null) line(t("themes.experimental"), "theme-note");
    if (!this.index) line(this.failure ? t("themes.failed", { error: this.failure }) : t("themes.loading"));
    else {
      const made = new Date(this.index.generatedAt);
      if (Date.now() - made.getTime() > OLD_AFTER_MS) line(t("themes.old", { date: made.toLocaleDateString(language()) }), "theme-note");
      line(!this.index.themes.length ? t("themes.empty") : this.reason() || (shown.length ? "" : t("themes.none")));
    }
    // Without the list what is on the card can still be removed.
    list.append(...shown.filter(({ record }) => this.index || record).map((one) => this.row(one)));
    if (list.childNodes.length) panel.append(list);
    if (this.index?.themes.length) {
      const add = this.button("themes.add", () => this.addThemes(), "secondary theme-add");
      add.dataset.focus = "add"; add.ariaHasPopup = "dialog"; panel.append(add);
    }
  }
  /** The themes of the list that are not on the card, to choose from. What is ticked there stands below the suite. */
  private addThemes(): void {
    this.further = this.dialog(t("themes.addTitle"));
    this.redrawn(this.further, () => this.drawFurther());
  }
  private drawFurther(): void {
    const body = this.further!, shown = this.themes().filter((one) => this.place(one).further), list = make("div", "theme-list");
    list.append(...shown.map((one) => this.row(one, true)));
    body.replaceChildren(make("p", "muted", !shown.length ? t("themes.allOnCard") : this.reason() || t("themes.addHelp", { button: t("packages.install") })), list);
  }
  /** The tick, what opens the details, and the button that removes the theme. `further`: in the dialog of the further ones. */
  private row(shown: Shown, further = false): HTMLElement {
    const { id, name, theme, offer } = shown, row = make("div", "theme-row"), tick = make("input"), open = make("button", "theme-open"), about = make("span", "theme-by");
    row.dataset.theme = id; tick.type = "checkbox"; tick.checked = this.isTicked(shown); tick.setAttribute("aria-label", name + " " + this.version(shown)); tick.setAttribute("aria-description", this.notes(shown).join(" | "));
    tick.dataset.focus = "tick-" + id; open.dataset.focus = "open-" + id;
    if (!offer.action) { tick.dataset.locked = "1"; tick.classList.toggle("theme-none", offer.state === "current" || offer.state === "gone"); }
    tick.addEventListener("change", () => this.choose(id, tick.checked));
    open.type = "button"; open.addEventListener("click", () => this.details(shown));
    about.append(this.version(shown), ...theme ? [" | ", ...this.publisher(theme)] : []);
    if (theme) open.append(this.picture(theme, 0));
    open.append(make("b", "", name), about);
    const notes = this.notes(shown);
    if (notes.length) open.append(make("span", "theme-says", notes.join(" | ")));
    row.append(tick, open);
    const [text, look] = further ? ["", ""] : this.state(shown);
    if (text) row.append(make("span", ("theme-state " + look).trim(), text));
    if (offer.remove) { const remove = this.button("themes.remove", () => this.remove(shown)); remove.dataset.focus = "remove-" + id; remove.setAttribute("aria-label", t("themes.remove") + ": " + name); row.append(remove); }
    return row;
  }
  /** An update is ticked until the pilot takes that away, as with a package. */
  private isTicked(shown: Shown): boolean { return this.place(shown).ticked; }
  private choose(id: string, on: boolean): void { this.ticks.set(id, on); this.draw(); this.page.chosen(); }
  /** What is said about a theme on the right of its row below the suite, and how it looks. */
  private state(shown: Shown): [string, string] {
    const { record, offer } = shown;
    if (offer.state === "update") return [t("themes.state.update"), "update"];
    if (!record && this.isTicked(shown)) return [t("themes.state.chosen"), "update"];
    if (!record || offer.state !== "current" && (offer.state !== "gone" || this.index)) return ["", ""];
    // Without a published RFSuite on the card nobody has looked for an update.
    return [t(this.suite() ? "themes.state.current" : "themes.state.installed"), ""];
  }
  private version({ theme, record, offer }: Shown): string {
    if (!record || !theme) return (theme ?? record!).version;
    return offer.state === "update" && record.version !== theme.version ? record.version + " → " + theme.version : record.version;
  }

  // ---- the dialogs: the further themes, and the details of a theme, which open above them

  /** On a phone over the whole window. */
  private dialog(title: string): HTMLElement {
    const dialog = make("dialog", "theme-dialog"), head = make("div", "theme-head"), heading = make("h2", "", title), body = make("div", "theme-body");
    const close = this.button("themes.close", () => this.shut(dialog), "secondary theme-close");
    close.setAttribute("aria-label", close.textContent!); close.textContent = "✕";
    heading.id = "theme-dialog-" + this.dialogs.length; dialog.setAttribute("aria-labelledby", heading.id);
    head.append(heading, close); dialog.append(head, body); document.body.append(dialog);
    this.dialogs.push(dialog);
    dialog.addEventListener("close", () => this.shut(dialog)); // Escape
    dialog.showModal();
    return body;
  }
  /** Closes a dialog, and the focus goes back to what opened it. */
  private shut(dialog: HTMLDialogElement): void {
    const at = this.dialogs.indexOf(dialog);
    if (at < 0) return;
    const further = dialog.contains(this.further);
    this.dialogs.splice(at, 1);
    if (further) this.further = null;
    dialog.close(); dialog.remove();
    // The button that opened it was drawn anew with each tick.
    if (further && document.activeElement === document.body) this.panel.querySelector<HTMLElement>('[data-focus="add"]')?.focus({ preventScroll: true });
  }
  private close(): void { while (this.dialogs.length) this.shut(this.dialogs.at(-1)!); }
  private details(shown: Shown): void {
    const { id, name, theme, offer } = shown, body = this.dialog(name), facts = make("dl", "theme-facts");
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
      if (theme.tested.length) fact("themes.tested", theme.tested.map(label).join(", "));
      fact("themes.screens", theme.resolutions.join(", "));
      fact("themes.size", Math.ceil(theme.size / 1024) + " KB");
    }
    body.append(facts);
    const notes = this.notes(shown), tags = make("div", "theme-tags"), buttons = make("div", "theme-buttons"), on = this.isTicked(shown);
    if (notes.length) { tags.append(...notes.map((note) => make("span", "theme-tag", note))); body.append(tags); }
    const reason = offer.action || !this.index ? "" : this.reason();
    if (reason) body.append(make("p", "muted", reason));
    if (offer.action) buttons.append(this.button(on ? "themes.unselect" : "themes.select", () => { this.shut(this.dialogs.at(-1)!); this.choose(id, !on); }, on ? "secondary" : "primary"));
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
    image.src = new URL([this.system.published, this.index!.commit, theme.id, "screenshots", file.path].join("/"), this.page.base).href;
    return image;
  }
  private button(text: string, work: () => void, look = "secondary"): HTMLButtonElement {
    const button = make("button", look, t(text)); button.type = "button"; button.addEventListener("click", work); return button;
  }
  private notes({ id, theme, offer }: Shown): string[] {
    const suite = this.suite(), needed = theme && neededRelease(this.index!, theme.contract), first = [];
    const values = { id, suite: suite ? suite.tag === null ? suite.version : label(suite.tag) : "", needed: needed ? label(needed) : "" };
    if (offer.state === "unfinished") first.push(offer.action ? t("themes.note.unfinished") : t("themes.state.unfinished"));
    if (offer.state === "own") first.push(t("themes.note.own", values));
    if (!theme && this.index) first.push(t("themes.note.gone"));
    // That the suite can show no theme at all is said once, above them.
    return [...first, ...offer.notes.filter((key) => key !== "contract" || suite!.contract).map((key) => {
      const note = t(`themes.note.${key === "newer" && !needed ? "newerUnpublished" : key}`, values);
      return offer.state === "update" && (key === "newer" || key === "older") ? t("themes.note.update", { note }) : note; // of the update, not of the version on the card
    })];
  }

  // ---- the actions on the card

  /** The ticked themes, each one that can be installed; none while another tab is open. */
  selected(): Shown[] { return !this.panel.isConnected ? [] : this.themes().filter((shown) => this.isTicked(shown)); }
  /** What is on the card for a theme as the pilot is asked, and what has to be said before a yes. */
  private async ask({ id, name, record }: Shown): Promise<{ question: ThemeQuestion; warning: string[] }> {
    const question = await this.page.service.themeQuestion(this.system, id, record);
    return { question, warning: question?.kind ? [t(question.kind === "own" ? "themes.confirmOwn" : "themes.confirmChanged", { id, name })] : [] };
  }
  /** As the pilot finds it again: RFSuite for Ethos lists a theme by its folder. */
  private named({ id, name, theme }: Shown): string { return name + " " + theme!.version + (this.system.name === "Ethos" ? " (" + id + ")" : ""); }
  /** What is said of those that were installed. */
  installedText(list: string): string { return this.system.name === "Ethos" ? t("themes.installedEthos", { list }) : t("themes.installed", { list }); }
  private notInstalled(name: string, error: unknown): string {
    return t("themes.notInstalled", { name, error: error instanceof ThemesChanged ? t("themes.changed") : this.page.errorText(error) });
  }
  /** Looks at the ticked themes on the card, and gives what installs them, for the list and the suite they were chosen
   * for: a suite installed before them has to be that one. One after the other, each downloaded and then written; Cancel
   * takes effect before the next is written. One that cannot be read or installed does not stop the others. */
  async prepare(signal: AbortSignal): Promise<ThemeRun> {
    const index = this.index!, suite = this.suite()!, asked: { shown: Shown; question: ThemeQuestion }[] = [], run: ThemeRun = { names: [], warnings: [], failed: [], done: [], left: [], install: async () => {} };
    for (const shown of this.selected()) {
      try {
        const { question, warning } = await this.ask(shown);
        // Its note stands first among those of a theme that can be installed, behind what is on the card.
        const warns = themeWarnings(shown.offer).length ? [t("themes.confirmNote", { name: shown.name, note: this.notes({ ...shown, offer: { ...shown.offer, state: "new", notes: themeWarnings(shown.offer) } })[0]! })] : [];
        asked.push({ shown, question }); run.warnings.push(...warns, ...warning); run.names.push(this.named(shown));
      } catch (error) { run.failed.push(this.notInstalled(shown.name, error)); }
    }
    run.install = async () => {
      const stopped = () => { if (signal.aborted) throw new Cancelled("Downloading theme", false); };
      for (const [at, { shown: { id, name, theme }, question }] of asked.entries()) {
        try {
          stopped();
          const files = await prepareTheme(this.system, this.page.base, index, theme!, suite, (event) => { this.page.progress(event); stopped(); }, { resuming: stopped });
          stopped();
          await this.page.service.installTheme(this.system, index, theme!, suite, files, question, (event) => this.page.progress(event));
          run.done.push(run.names[at]!); this.ticks.delete(id);
        } catch (error) {
          if (error instanceof Cancelled) { run.left = run.names.slice(at); return; }
          if (error instanceof ThemesChanged) void this.load();
          run.failed.push(this.notInstalled(name, error));
        }
      }
    };
    return run;
  }
  private remove(shown: Shown): void {
    const { id, name } = shown;
    void this.page.run(async (signal) => {
      const { question, warning } = await this.ask(shown);
      if (signal.aborted) throw new Cancelled("Removing theme", false);
      if (!window.confirm([...warning, t("themes.confirmRemove", { name, card: this.page.session()!.label })].join("\n\n"))) return;
      this.close(); this.page.committed();
      await this.page.service.removeTheme(this.system, id, question, (event) => this.page.progress(event));
      this.ticks.delete(id);
      await this.page.finished(t("themes.removed", { name }), t("themes.done"));
    }).then(() => { if (document.activeElement === document.body) (this.panel.querySelector<HTMLElement>(`[data-focus="open-${id}"]`) ?? this.panel.querySelector<HTMLElement>('.theme-open, [data-focus="add"]'))?.focus({ preventScroll: true }); }); // the button was off meanwhile
  }
}
