import type { PackageId } from "./model.js";
import { policyFor } from "./policies.js";

// Master and the official branches of a package, as the desktop app lists them in the Version
// list (standalone/development.py: discover_version_entries). The page cannot build from source,
// so it shows them as entries of the desktop app only.
export interface VersionEntry {
  name: string;
  commit: string;
  date: string;
  default: boolean;
}

const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH_PAGES = 3; // 100 branches a page; the official repositories have far fewer

/** Rotorflight 1 is not recognised on a card, so its branch of the Lua Scripts is not offered. */
const leftOut = (id: PackageId, branch: VersionEntry) => id === "lua-scripts" && !branch.default && branch.name.startsWith("RF-1.");

/** "master (abc1234, 2026-12-01)", or without the date when GitHub did not give one. */
export function versionEntry(entry: VersionEntry): string {
  return entry.name + " (" + entry.commit.slice(0, 7) + (entry.date ? ", " + entry.date : "") + ")";
}

async function json(fetcher: typeof fetch, url: string): Promise<unknown> {
  const response = await fetcher(url, { headers: { Accept: "application/vnd.github+json" }, redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(url.replace("https://api.github.com/repos/", "") + ": HTTP " + response.status);
  return response.json();
}

export async function discoverVersionEntries(id: PackageId, fetcher: typeof fetch = globalThis.fetch): Promise<VersionEntry[]> {
  const base = "https://api.github.com/repos/" + policyFor(id).repository;
  const info = await json(fetcher, base) as { default_branch?: unknown };
  const branches: VersionEntry[] = [];
  for (let page = 1; page <= BRANCH_PAGES; page++) {
    const rows = await json(fetcher, base + "/branches?per_page=100&page=" + page);
    if (!Array.isArray(rows) || rows.length > 100) throw new Error("Unexpected branch listing.");
    for (const row of rows) {
      const name = row?.name, commit = row?.commit?.sha;
      if (typeof name !== "string" || !name || name.length > 255 || /[\x00-\x1f\x7f]/.test(name) || typeof commit !== "string" || !COMMIT.test(commit)) {
        throw new Error("Unexpected branch listing.");
      }
      branches.push({ name, commit, date: "", default: name === info.default_branch });
    }
    if (rows.length < 100) break;
  }
  if (branches.filter((branch) => branch.default).length !== 1) throw new Error("The official default branch is missing or ambiguous.");
  branches.sort((a, b) => Number(b.default) - Number(a.default) || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  try {
    const row = await json(fetcher, base + "/commits/" + branches[0].commit) as { commit?: { committer?: { date?: unknown } } };
    const date = String(row?.commit?.committer?.date ?? "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) branches[0].date = date;
  } catch { /* the entries still appear, only without the date */ }
  return branches.filter((branch) => !leftOut(id, branch));
}
