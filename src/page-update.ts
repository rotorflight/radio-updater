// The desktop app says when a newer updater is published (standalone/update_check.py). The page
// learns it from its service worker: a new build that takes control of an already controlled page
// is a newer updater. The first install of a worker is not (there was no controller before).
// The page is never reloaded by itself, and the Reload button waits while an action runs.
export class PageUpdate {
  private offered = false;
  private controlled: boolean;
  constructor(controlledAtLoad: boolean) { this.controlled = controlledAtLoad; }

  /** A new service worker took control: whether to show the notice now. A page that started
   * without one is claimed by the first worker, and only a later replacement is a newer build. */
  controllerChanged(): boolean {
    if (!this.controlled) { this.controlled = true; return false; }
    if (this.offered) return false;
    this.offered = true;
    return true;
  }

  /** The pilot pressed Reload: only when no action runs. */
  mayReload(busy: boolean): boolean {
    return this.offered && !busy;
  }
}
