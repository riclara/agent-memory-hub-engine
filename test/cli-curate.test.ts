// Review del cierre de la deuda H8 (P2 CLI): `amh curate --timeout-ms`
// inválido debe fallar con exit 1 SIN adquirir el lock del data dir.
// Antes el process.exit(1) vivía dentro del try/finally del action, así
// que el finally nunca corría y quedaba `hub.lock` atrás (además, la
// validación ocurría DESPUÉS de openStore/buildCuratorDeps: con providers
// mal configurados un timeout inválido podía devolver `curator_unavailable`
// en vez del error de validación).
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");
const cli = path.join(repoRoot, "src", "cli.ts");

async function runCurate(
  args: string[],
  dataDir: string,
): Promise<{ code: number | null; out: string }> {
  try {
    const r = await execFileAsync(
      tsxBin,
      [cli, "curate", ...args, "--data-dir", dataDir],
      { cwd: repoRoot, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
    );
    return { code: r.status ?? 0, out: `${r.stdout}${r.stderr}` };
  } catch (e) {
    const err = e as { code?: number | null; stdout?: string; stderr?: string };
    return {
      code: err.code ?? null,
      out: `${err.stdout ?? ""}${err.stderr ?? ""}`,
    };
  }
}

describe("CLI: amh curate --timeout-ms inválido no deja lock ni corre la corrida", () => {
  it("valor no numérico → exit 1, mensaje de validación y data dir sin hub.lock", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-to-"));
    try {
      const r = await runCurate(["--timeout-ms", "bad"], dataDir);
      expect(r.code).toBe(1);
      expect(r.out).toContain("--timeout-ms inválido");
      // La validación ocurre ANTES de openStore: el lock ni se crea.
      const entries = await readdir(dataDir);
      expect(entries).not.toContain("hub.lock");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("fuera de rango y no entero → exit 1 sin hub.lock", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-to-"));
    try {
      for (const bad of ["-1", "1.5", "99999999999"]) {
        const r = await runCurate(["--timeout-ms", bad], dataDir);
        expect(r.code, `--timeout-ms ${bad}`).toBe(1);
        expect(r.out).toContain("--timeout-ms inválido");
        const entries = await readdir(dataDir);
        expect(entries, `hub.lock tras --timeout-ms ${bad}`).not.toContain(
          "hub.lock",
        );
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});