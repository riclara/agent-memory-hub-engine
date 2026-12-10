// Separación de ambientes en la misma máquina: `AMH_DATA_DIR` fija el data
// dir por defecto de todos los comandos (el default de `--data-dir`), sin
// necesidad de pasarlo comando por comando. Así desarrollo y producción
// coexisten con data dirs (y puertos) distintos sin pelearse por el lock
// (`hub.lock`, dueño único) ni por los datos. Ver docs/produccion.md §5.
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { openTestStore } from "./helpers/store-template.js";
import { getConfig } from "../src/config.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");
const cli = path.join(repoRoot, "src", "cli.ts");

async function readServer(dataDir: string): Promise<Record<string, unknown>> {
  const store = await openTestStore(dataDir);
  try {
    return (await getConfig(store.pg, "server")) as Record<string, unknown>;
  } finally {
    await store.close();
  }
}

async function run(args: string[], env: Record<string, string>) {
  return execFileAsync(tsxBin, [cli, ...args], {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

describe("CLI: AMH_DATA_DIR (separación de ambientes)", () => {
  it("fija el data dir por defecto: sin --data-dir, usa la env var", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-env-"));
    try {
      const r = await run(
        ["config", "set", "server", '{"maxSessions":7}'],
        { AMH_DATA_DIR: dataDir },
      );
      expect(r.status ?? 0).toBe(0);
      // La config se persistió en el dir de la env var (no en el default).
      expect((await readServer(dataDir)).maxSessions).toBe(7);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("--data-dir explícito gana sobre AMH_DATA_DIR", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-env-flag-"));
    const envDir = await mkdtemp(path.join(os.tmpdir(), "amh-env-var-"));
    try {
      const r = await run(
        ["config", "set", "server", '{"maxSessions":9}', "--data-dir", dataDir],
        { AMH_DATA_DIR: envDir },
      );
      expect(r.status ?? 0).toBe(0);
      // Gana el flag explícito: la config quedó en dataDir, no en envDir.
      expect((await readServer(dataDir)).maxSessions).toBe(9);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
      await rm(envDir, { recursive: true, force: true });
    }
  });
});
