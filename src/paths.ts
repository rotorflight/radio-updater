// SD cards normally use case-insensitive FAT names. Treat names the same way
// even on a case-sensitive development filesystem.
export function validPath(path: string, allowRoot = false): string {
  if (allowRoot && path === "") return path;
  if (path.length > 1024 || path === "" || path.includes("\\") || path.startsWith("/") || /[\u0000-\u001f\u007f<>:"|?*]/.test(path)) {
    throw new Error("Invalid card path: " + path);
  }
  for (const part of path.split("/")) {
    if (!part || part === "." || part === ".." || part.length > 255 || /[. ]$/.test(part) ||
        /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)) {
      throw new Error("Invalid card path component: " + part);
    }
  }
  return path;
}
export const key = (path: string) => path.toLowerCase();
export const within = (path: string, tree: string) => key(path) === key(tree) || key(path).startsWith(key(tree) + "/");
export const parent = (path: string) => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
export const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const join = (base: string, child: string) => validPath(base ? base + "/" + child : child);

export function checkUniquePaths(paths: readonly string[]): void {
  const files = new Set<string>();
  const components = new Map<string, string>();
  for (const path of paths) {
    validPath(path);
    const canonical = key(path);
    if (files.has(canonical)) throw new Error("Duplicate filename: " + path);
    files.add(canonical);
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const component = parts.slice(0, i).join("/");
      const previous = components.get(key(component));
      if (previous && previous !== component) throw new Error("Case collision: " + component + " / " + previous);
      components.set(key(component), component);
    }
  }
  for (const path of paths) {
    for (let directory = parent(path); directory; directory = parent(directory)) {
      if (files.has(key(directory))) throw new Error("File/directory collision: " + directory);
    }
  }
}
