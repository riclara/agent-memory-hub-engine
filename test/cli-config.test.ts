// D2 (review residuals): `amh config set <key> <json>` — la UI no expone
// `server`, así que sin este comando un operador no podía habilitar su LLM
// privado (`server.probe_allowed_hosts`). El comando valida ANTES de
// persistir: si la config resultante es inválida, no queda guardada.
import { describe, it, expect } from "vitest";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { openTestStore } from "./helpers/store-template.js";
import { getConfig, ensureDefaults } from "../src/config.js";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");
const cli = path.join(repoRoot, "src", "cli.ts");

async function runConfig(
  args: string[],
  dataDir: string,
): Promise<{ code: number | null; out: string }> {
  try {
    const r = await execFileAsync(
      tsxBin,
      [cli, "config", ...args, "--data-dir", dataDir],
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

async function readServer(dataDir: string): Promise<unknown> {
  const store = await openTestStore(dataDir);
  try {
    return await getConfig(store.pg, "server");
  } finally {
    await store.close();
  }
}

async function readSearch(dataDir: string): Promise<unknown> {
  const store = await openTestStore(dataDir);
  try {
    return await getConfig(store.pg, "search");
  } finally {
    await store.close();
  }
}

describe("CLI: amh config set (D2)", () => {
  it("set válido persiste y hace merge con la config existente", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-cfg-"));
    try {
      // Primer set: agrega probe_allowed_hosts sobre los defaults.
      const r1 = await runConfig(
        ["set", "server", '{"probe_allowed_hosts":["10.0.0.5"]}'],
        dataDir,
      );
      expect(r1.code).toBe(0);
      const s1 = (await readServer(dataDir)) as Record<string, unknown>;
      expect(s1.probe_allowed_hosts).toEqual(["10.0.0.5"]);
      // El merge preserva el resto de la sección (no reemplaza todo).
      expect(s1.host).toBeDefined();
      expect(s1.port).toBeDefined();

      // Segundo set parcial: no borra probe_allowed_hosts.
      const r2 = await runConfig(
        ["set", "server", '{"maxSessions":5}'],
        dataDir,
      );
      expect(r2.code).toBe(0);
      const s2 = (await readServer(dataDir)) as Record<string, unknown>;
      expect(s2.probe_allowed_hosts).toEqual(["10.0.0.5"]);
      expect(s2.maxSessions).toBe(5);
      expect(r2.out).toMatch(/reinici/i); // avisa que hace falta reiniciar
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("set inválido (rango bloqueado) → exit 1, NO persiste y deja el lock limpio (D2-1)", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-cfg-"));
    try {
      const r = await runConfig(
        ["set", "server", '{"probe_allowed_hosts":["169.254.169.254"]}'],
        dataDir,
      );
      expect(r.code).toBe(1);
      expect(r.out).toContain("probe_allowed_hosts");
      // D2-1: el exit dentro del try debe cerrar el store (finally):
      // hub.lock NO queda atrás con un pid muerto.
      expect(existsSync(path.join(dataDir, "hub.lock"))).toBe(false);
      const s = (await readServer(dataDir)) as Record<string, unknown>;
      expect(s.probe_allowed_hosts ?? []).not.toContain("169.254.169.254");
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("revert del camino validateConfig cruzado: embedding mismatch con index_meta (D2-2)", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-cfg-"));
    try {
      // Sellar index_meta con la config default (id=1) para que el
      // mismatch de identidad lo dispare `validateConfig`, no la sección.
      const seed = await openTestStore(dataDir);
      await ensureDefaults(seed.pg);
      const before = await getConfig(seed.pg, "embedding");
      await seed.pg.query(
        `INSERT INTO index_meta (id, model_id, dim)
         VALUES (1, $1, $2) ON CONFLICT (id) DO NOTHING`,
        [(before as { model_id: string }).model_id, (before as { dim: number }).dim],
      );
      await seed.close();

      const r = await runConfig(
        ["set", "embedding", '{"model_id":"otro-modelo","dim":768}'],
        dataDir,
      );
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/revirtió|inválida/i);
      // La config previa queda intacta (revert del red de seguridad).
      const store = await openTestStore(dataDir);
      try {
        const emb = await getConfig(store.pg, "embedding");
        expect(emb).toEqual(before);
      } finally {
        await store.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("data dir lockeado por un hub vivo → exit 1 y mensaje claro (D2-2)", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-cfg-"));
    try {
      // Simular el hub vivo: abrir el store desde este proceso (lock).
      const holder = await openTestStore(dataDir);
      try {
        const r = await runConfig(
          ["set", "server", '{"maxSessions":5}'],
          dataDir,
        );
        expect(r.code).toBe(1);
        expect(r.out).toMatch(/detené|lock/i);
      } finally {
        await holder.close();
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("sección desconocida y JSON inválido → exit 1", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-cfg-"));
    try {
      const badKey = await runConfig(["set", "bogus", "{}"], dataDir);
      expect(badKey.code).toBe(1);
      expect(badKey.out).toMatch(/bogus|desconocida|válida/i);

      const badJson = await runConfig(
        ["set", "server", "{no-es-json}"],
        dataDir,
      );
      expect(badJson.code).toBe(1);
      expect(badJson.out).toMatch(/json|inválid/i);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  // 5d (C3): `amh config set search '{...}'` — el piso del search se
  // cambia sin recompilar; la sección se valida ANTES de persistir.
  it("set search válido persiste y mergea (5d)", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-cfg-"));
    try {
      const r = await runConfig(
        ["set", "search", '{"min_similarity":0.28}'],
        dataDir,
      );
      expect(r.code).toBe(0);
      expect(await readSearch(dataDir)).toMatchObject({ min_similarity: 0.28 });

      // Merge parcial: conserva min_similarity y agrega max_vector_only.
      const r2 = await runConfig(
        ["set", "search", '{"max_vector_only":2}'],
        dataDir,
      );
      expect(r2.code).toBe(0);
      expect(await readSearch(dataDir)).toMatchObject({
        min_similarity: 0.28,
        max_vector_only: 2,
      });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("set search inválido → exit 1 y NO persiste (5d)", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "amh-cli-cfg-"));
    try {
      const r = await runConfig(
        ["set", "search", '{"min_similarity":1.5}'],
        dataDir,
      );
      expect(r.code).toBe(1);
      expect(r.out).toContain("min_similarity");
      // Sigue el default sembrado por ensureDefaults.
      expect(await readSearch(dataDir)).toMatchObject({ min_similarity: 0.3 });
      expect(existsSync(path.join(dataDir, "hub.lock"))).toBe(false);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
