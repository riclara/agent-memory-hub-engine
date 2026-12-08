import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * N1: fuente ÚNICA de la versión = `version` de package.json.
 * `amh --version` (cli) y el `serverInfo` de MCP (server) la leen de
 * acá; ningún literal de versión afuera.
 *
 * Se resuelve caminando hacia arriba desde este archivo hasta un
 * package.json con name "agent-memory-hub" (funciona igual desde src/
 * y desde dist/, y dentro de node_modules de un proyecto consumidor).
 */
function findPackageJson(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, "package.json");
    if (fs.existsSync(candidate)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(candidate, "utf8")) as {
          name?: string;
        };
        if (pkg.name === "agent-memory-hub") return candidate;
      } catch {
        // package.json corrupto/ajeno: seguir subiendo.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error("No se encontró package.json de agent-memory-hub");
    }
    dir = parent;
  }
}

const pkg = JSON.parse(
  fs.readFileSync(findPackageJson(), "utf8"),
) as { version?: string };

if (typeof pkg.version !== "string" || pkg.version === "") {
  throw new Error("package.json sin campo version");
}

export const VERSION: string = pkg.version;