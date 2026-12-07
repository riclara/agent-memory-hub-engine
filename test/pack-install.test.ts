// H8 re-review P2: empaquetado end-to-end automatizado — `npm pack` →
// `npm install` del tarball en un proyecto limpio → el bin instalado
// (`amh`) corre `--version`, `doctor`, `init` y `start`.
//
// El reviewer verificó esto manualmente; este test lo fija de forma
// automática. Requiere red (instalar deps + primer descargo del modelo),
// así que se excluye de `test:hermetic`. El data dir de `init` es
// PERSISTENTE bajo $TMPDIR (mismo patrón que el cache de h2): la primera
// corrida descarga el modelo una vez; las siguientes pegan al cache.
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Data dir persistente para `init`/`start`: el modelo se cachea entre corridas. */
const PERSISTENT_DATA_DIR = path.join(os.tmpdir(), "amh-pack-install-data");

async function run(
  cmd: string,
  args: string[],
  opts: { cwd: string; timeout?: number },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  try {
    const r = await execFileAsync(cmd, args, { ...opts, maxBuffer: 16 * 1024 * 1024 });
    return { stdout: r.stdout, stderr: r.stderr, code: r.status ?? 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; code?: number | null };
    return {
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
      code: err.code ?? null,
    };
  }
}

describe("P2 re-review: el tarball instalado corre en ambiente limpio", () => {
  it("npm pack → npm install → amh --version / doctor / init / start", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "amh-packinst-"));
    let child: ChildProcess | null = null;
    try {
      // 1. Empaquetar (el tarball queda en tmp/, no ensucia el repo).
      const pack = await run("npm", ["pack", "--pack-destination", tmp, "--json"], {
        cwd: repoRoot,
        timeout: 120_000,
      });
      expect(pack.code, `npm pack falló: ${pack.stderr}`).toBe(0);
      // `npm pack --json` devuelve un ARRAY con la info del tarball.
      const parsed = JSON.parse(pack.stdout) as
        | Array<{ filename?: string }>
        | { filename?: string };
      const info = (Array.isArray(parsed) ? parsed[0] : parsed) ?? {};
      expect(info.filename).toBeTruthy();
      const tgz = path.join(tmp, info.filename as string);

      // 2. Proyecto limpio + instalación del tarball (deps desde registry).
      const proj = path.join(tmp, "proj");
      await mkdir(proj, { recursive: true });
      await writeFile(
        path.join(proj, "package.json"),
        JSON.stringify({ name: "pack-proj", private: true, version: "0.0.0" }),
      );
      const inst = await run(
        "npm",
        ["install", "--no-audit", "--no-fund", tgz],
        { cwd: proj, timeout: 300_000 },
      );
      expect(inst.code, `npm install falló: ${inst.stderr}`).toBe(0);

      const amh = path.join(proj, "node_modules", ".bin", "amh");

      // 3. Wiring del bin.
      const v = await run(amh, ["--version"], { cwd: proj, timeout: 30_000 });
      expect(v.code).toBe(0);
      expect(v.stdout.trim()).toBe("0.1.0");

      // 4. doctor en data dir fresco: migraciones desde dist/ sin crash.
      const fresh = path.join(tmp, "doctor-data");
      const doc = await run(amh, ["doctor", "--data-dir", fresh], {
        cwd: proj,
        timeout: 120_000,
      });
      const docOut = `${doc.stdout}${doc.stderr}`;
      expect(docOut).not.toMatch(/Cannot read properties of null|TypeError/);
      expect(docOut).toMatch(/migracion|migración|tablas|Data dir/i);

      // 5. init sobre data dir persistente (cache del modelo entre corridas;
      // la primera baja el modelo — tolerante a fallos de red, pero aquí hay
      // red y el timeout da margen).
      const init = await run(amh, ["init", "--data-dir", PERSISTENT_DATA_DIR], {
        cwd: proj,
        timeout: 600_000,
      });
      expect(init.code, `amh init falló: ${init.stderr}`).toBe(0);
      expect(`${init.stdout}${init.stderr}`).toContain("Hub inicializado");

      // 6. start: el bin instalado arranca el hub y sirve HTTP de verdad.
      // `start` no tiene --port (bind 127.0.0.1:8787 por config); si el
      // puerto está ocupado, serve() avisa y el proceso sigue — el test no
      // depende de eso: siempre exige "Hub listo" y, si el HTTP arrancó,
      // hace un GET real.
      child = spawn(amh, ["start", "--data-dir", PERSISTENT_DATA_DIR], {
        cwd: proj,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout?.on("data", (c: Buffer) => {
        out += c.toString();
      });
      child.stderr?.on("data", (c: Buffer) => {
        out += c.toString();
      });
      const deadline = Date.now() + 120_000;
      while (
        !/Hub HTTP en|Ctrl-C para salir/.test(out) &&
        Date.now() < deadline &&
        child.exitCode === null
      ) {
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(out, `amh start no arrancó: ${out}`).toContain("Hub listo");
      if (out.includes("Hub HTTP en")) {
        const res = await fetch("http://127.0.0.1:8787/ui");
        // 200 (dashboard) o 302 — nunca 5xx: el servidor instalado responde.
        expect(res.status).toBeLessThan(500);
        await res.arrayBuffer().catch(() => {});
      }
    } finally {
      if (child !== null && child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => {
          child?.once("exit", () => r());
          setTimeout(r, 5_000);
        });
      }
      await rm(tmp, { recursive: true, force: true });
    }
  }, 900_000);
});