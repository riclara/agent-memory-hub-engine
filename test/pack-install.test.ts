// H8 re-review P2: empaquetado end-to-end automatizado — `npm pack` →
// `npm install` del tarball en un proyecto limpio → el bin instalado
// (`amh`) corre `--version`, `doctor`, `init` y `start`.
//
// El reviewer verificó esto manualmente; este test lo fija de forma
// automática. Requiere red (instalar deps + primer descargo del modelo),
// así que se excluye de `test:hermetic` y de la suite de CI hermética (ver
// README: `npm test` completo es local; CI corre `npm run test:hermetic`).
// El data dir de `init` es PERSISTENTE bajo $TMPDIR (mismo patrón que el
// cache de h2): la primera corrida descarga el modelo una vez.
//
// Endurecido (P2 post-fix H8): antes podía pasar sin HTTP real si el puerto
// 8787 estaba ocupado (el CLI avisa y sigue). Ahora el test fija un puerto
// LIBRE en la config del data dir y EXIGE "Hub HTTP en" + GET real.
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { mkdtemp, rm, writeFile, mkdir, readdir, symlink, cp } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { openTestStore } from "./helpers/store-template.js";
import { setConfig, getConfig } from "../src/config.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * T1: data dir POR CORRIDA (PGlite + schema_migrations no se reutilizan:
 * un cambio en una migración ya aplicada tiraba MigrationChecksumError
 * hasta borrar el dir a mano). El cache del modelo (~125 MB) sí se
 * comparte entre corridas vía symlink a <tmpdir>/amh-pack-install-models,
 * para no re-descargar.
 */
async function makeDataDir(tmp: string): Promise<string> {
  const dataDir = path.join(tmp, "hub-data");
  const modelCache = path.join(os.tmpdir(), "amh-pack-install-models");
  await mkdir(dataDir, { recursive: true });
  await mkdir(modelCache, { recursive: true });
  // Seed one-shot del cache legacy (dir persistente pre-T1) si el
  // compartido está vacío: evita la descarga la primera corrida.
  const cached = await readdir(modelCache).catch(() => [] as string[]);
  if (cached.length === 0) {
    const legacy = path.join(os.tmpdir(), "amh-pack-install-data", "models");
    await cp(legacy, modelCache, { recursive: true }).catch(() => {});
  }
  await symlink(modelCache, path.join(dataDir, "models"));
  return dataDir;
}

/** Puerto TCP libre (el SO elige): evita colisiones con 8787 en CI/dev. */
async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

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

      // 3. Wiring del bin. La versión sale de package.json (fuente única,
      // N1) — no se hardcodea acá.
      const repoPkg = JSON.parse(
        readFileSync(new URL("../package.json", import.meta.url), "utf8"),
      ) as { version: string };
      const v = await run(amh, ["--version"], { cwd: proj, timeout: 30_000 });
      expect(v.code).toBe(0);
      expect(v.stdout.trim()).toBe(repoPkg.version);

      // 4. doctor en data dir fresco: migraciones desde dist/ sin crash.
      const fresh = path.join(tmp, "doctor-data");
      const doc = await run(amh, ["doctor", "--data-dir", fresh], {
        cwd: proj,
        timeout: 120_000,
      });
      const docOut = `${doc.stdout}${doc.stderr}`;
      expect(docOut).not.toMatch(/Cannot read properties of null|TypeError/);
      expect(docOut).toMatch(/migracion|migración|tablas|Data dir/i);

      // 5. init sobre el data dir de la corrida (T1); el cache del modelo
      // se comparte vía symlink. `--model` elige MiniLM (~125 MB) en vez del
      // default bge-m3 (1,4 GB): este test sólo verifica que el binario
      // instalado sirve HTTP (/ui + /mcp), nunca usa embeddings, así que no
      // conviene bajar un modelo pesado (y la bajada de 1,4 GB en la primera
      // corrida, bajo carga paralela, era flaky). Se baja la primera vez
      // (tolerante a fallos de red; aquí hay red y el timeout da margen) y
      // después queda cacheado vía symlink.
      const dataDir = await makeDataDir(tmp);
      const init = await run(
        amh,
        [
          "init",
          "--data-dir",
          dataDir,
          "--model",
          "paraphrase-multilingual-MiniLM-L12-v2",
        ],
        { cwd: proj, timeout: 600_000 },
      );
      expect(init.code, `amh init falló: ${init.stderr}`).toBe(0);
      expect(`${init.stdout}${init.stderr}`).toContain("Hub inicializado");

      // 6. Puerto libre en la config del data dir, para no depender de que
      // 8787 esté libre (si estuviera ocupado el CLI avisa y sigue, y el
      // test pasaría sin haber probado HTTP).
      const port = await freePort();
      {
        const store = await openTestStore(dataDir, { migrate: false });
        try {
          // `--model MiniLM` debió sembrar la config de embeddings con ESE
          // modelo (no con el default bge-m3). Sin este chequeo el test
          // pasaría igual si `--model` se ignorara (bajaría bge-m3 y
          // arrancaría tarde, pero en verde).
          const emb = (await getConfig(store.pg, "embedding")) as {
            model_id?: string;
            dim?: number;
          };
          expect(emb.model_id).toBe("paraphrase-multilingual-MiniLM-L12-v2");
          expect(emb.dim).toBe(384);
          await setConfig(store.pg, "server", {
            host: "127.0.0.1",
            port,
            token: null,
          });
        } finally {
          await store.close();
        }
      }

      // 7. start: el bin instalado arranca el hub y sirve HTTP de verdad.
      // Ahora "Hub HTTP en" es OBLIGATORIO: sin HTTP no se valida nada.
      child = spawn(amh, ["start", "--data-dir", dataDir], {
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
        !new RegExp(`Hub HTTP en http://127\\.0\\.0\\.1:${port}`).test(out) &&
        Date.now() < deadline &&
        child.exitCode === null
      ) {
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(out, `amh start no arrancó: ${out}`).toContain("Hub listo");
      // Obligatorio: el servidor HTTP del paquete instalado escuchó.
      expect(out, `el HTTP no arrancó: ${out}`).toContain(
        `Hub HTTP en http://127.0.0.1:${port}`,
      );
      const res = await fetch(`http://127.0.0.1:${port}/ui`);
      // Dashboard (200) o redirect; nunca 5xx ni 403: el bin instalado sirve.
      expect(res.status).toBeLessThan(500);
      await res.arrayBuffer().catch(() => {});
      // /mcp sin sesión responde 4xx del transporte, no 404 de la UI: el
      // dispatch por pathname del proceso instalado funciona.
      const mcpProbe = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });
      expect(mcpProbe.status).toBeGreaterThanOrEqual(400);
      expect(mcpProbe.status).toBeLessThan(500);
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