// Offers the desktop app from the updater's own GitHub releases: the newest final release,
// else the newest snapshot, with the build that fits this computer first.
export interface DesktopBuild { system: "windows" | "macos" | "linux"; arch: string; name: string; url: string; size: number }
export interface DesktopRelease { tag: string; name: string; prerelease: boolean; url: string; builds: DesktopBuild[] }

const ASSET = /^rotorflight-updater-.+-(windows|macos|linux)-([a-z0-9_]+)\.zip$/;

export function pickRelease(releases: any[]): DesktopRelease | null {
  const usable = (releases ?? []).filter((r) => r && !r.draft && /^(release|snapshot)\//.test(r.tag_name ?? ""));
  const chosen = usable.find((r) => !r.prerelease) ?? usable[0];
  if (!chosen) return null;
  const builds: DesktopBuild[] = [];
  for (const asset of chosen.assets ?? []) {
    const match = ASSET.exec(asset?.name ?? "");
    if (match && typeof asset.browser_download_url === "string" && asset.browser_download_url.startsWith("https://github.com/")) {
      builds.push({ system: match[1] as DesktopBuild["system"], arch: match[2], name: asset.name, url: asset.browser_download_url, size: asset.size });
    }
  }
  return builds.length ? { tag: chosen.tag_name, name: chosen.name || chosen.tag_name, prerelease: !!chosen.prerelease, url: chosen.html_url, builds } : null;
}

/** This computer's system and, where the browser tells, its processor. */
export async function thisComputer(): Promise<{ system: DesktopBuild["system"] | null; arch: string | null }> {
  const agent = navigator.userAgent;
  const system = /Windows/.test(agent) ? "windows" : /Mac OS X|Macintosh/.test(agent) ? "macos" : /Linux/.test(agent) && !/Android/.test(agent) ? "linux" : null;
  let arch: string | null = null;
  const data = (navigator as any).userAgentData;
  if (data?.getHighEntropyValues) {
    try { const v = await data.getHighEntropyValues(["architecture"]); arch = v.architecture === "arm" ? "arm64" : v.architecture === "x86" ? "x64" : null; }
    catch { /* not told */ }
  }
  return { system, arch };
}

export function rankBuilds(builds: DesktopBuild[], computer: { system: string | null; arch: string | null }): DesktopBuild[] {
  const score = (b: DesktopBuild) => (b.system === computer.system ? 2 : 0) + (b.arch === computer.arch ? 1 : 0);
  return [...builds].sort((a, b) => score(b) - score(a));
}
