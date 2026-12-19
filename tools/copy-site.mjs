import { cp, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
await mkdir(path.join(root, "dist"), { recursive: true });
await cp(path.join(root, "site"), path.join(root, "dist"), { recursive: true });
