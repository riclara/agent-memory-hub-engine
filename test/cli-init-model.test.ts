// `amh init --model <id>`: siembra un modelo de embeddings elegido (en vez del
// default bge-m3) y lo cachea durante el warmup del init. Permite arrancar una
// instalación con un modelo liviano (p. ej. MiniLM ~125 MB) sin bajar el
// default de 1,4 GB — es lo que usa `test/pack-install` para no pagar esa
// descarga. Acá se cubre la validación del catálogo: un id desconocido tiene
// que fallar claro, ANTES de validar o bajar nada.
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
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

// execFileAsync rechaza con exit != 0; capturamos code/stdout/stderr para
// poder asertar sobre el fallo (mismo patrón que el helper de pack-install).
async function run(args: string[]) {
  try {
    const r = await execFileAsync(tsxBin, [cli, ...args], {
      cwd: repoRoot,
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { stdout: r.stdout, stderr: r.stderr, code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number | null };
    return {
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
      code: err.code ?? null,
    };
  }
}

describe("CLI: amh init --model", () => {
  it("un id fuera del catálogo falla con un error claro", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-init-model-"));
    try {
      const r = await run([
        "init",
        "--data-dir",
        dataDir,
        "--model",
        "modelo-inventado-9000",
      ]);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/Modelo desconocido/);
      // El error lista el catálogo, para que se pueda elegir un id válido.
      expect(r.stderr).toMatch(/bge-m3/);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
