import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig, validateConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

// Tests herméticos de los hallazgos de la review H1-H3 (P0/P1):
// sin red ni modelo real (M11).

let dataDir: string;
let store: Store;
let provider: FakeEmbeddingProvider;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-fix-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  // Config alineada con el provider fake.
  await setConfig(store.pg, "embedding", {
    model_id: "fake-model",
    dim: 384,
  });
  provider = new FakeEmbeddingProvider("fake-model", 384);
  service = new MemoryService(PgMemoryRepository.fromStore(store.pg), provider);
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("A1: identidad del índice (index_meta)", () => {
  it("la primera escritura sella index_meta con el modelo usado", async () => {
    await service.remember({ texto: "dato uno", tipo: "fact" });
    const meta = await store.pg.query<{ model_id: string; dim: number }>(
      "SELECT model_id, dim FROM index_meta WHERE id = 1",
    );
    expect(meta.rows[0]).toEqual({ model_id: "fake-model", dim: 384 });
  });

  it("cambiar el modelo de config con la misma dim NO pasa: fail loud", async () => {
    await service.remember({ texto: "dato uno", tipo: "fact" });
    // Mismo dim, otro modelo: antes de la review esto pasaba (A1).
    await setConfig(store.pg, "embedding", {
      model_id: "otro-modelo-384",
      dim: 384,
    });
    const result = await validateConfig(store.pg);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("Reindexación"))).toBe(true);
    // P2-6: el aviso debe mencionar la recalibración de umbrales.
    expect(
      result.errors.some((e) => e.includes("calibrate") && e.includes("recalibrar")),
    ).toBe(true);

    // Y la escritura también falla.
    await expect(
      service.remember({ texto: "dato dos", tipo: "fact" }),
    ).rejects.toMatchObject({ code: "embedding_mismatch" });
  });
});

describe("M1/M2: dedupe por similitud pura (recalibrado dic 2026)", () => {
  // Antes: doble filtro (similitud ≥ 0.92 Y keyword exacta en común).
  // Dogfood demostró que con paráfrasis reales nunca disparaba (el
  // modelo da ~0.6 a frases equivalentes). Ahora: similitud pura ≥
  // remember_threshold (default 0.5), sin exigir keywords.
  it("sin keywords también reporta duplicados (similitud pura)", async () => {
    await service.remember({ texto: "texto idéntico", tipo: "fact" });
    const r = await service.remember({
      texto: "texto idéntico",
      tipo: "fact",
    });
    expect(r.duplicados_posibles.length).toBeGreaterThanOrEqual(1);
    expect(r.duplicados_posibles[0].similitud).toBeGreaterThanOrEqual(0.5);
  });

  it("keywords distintas NO filtran el aviso (ya no se exige solape)", async () => {
    await service.remember({
      texto: "primera nota sobre pglite",
      tipo: "fact",
      keywords: ["pglite"],
    });
    const r = await service.remember({
      texto: "segunda nota sobre pglite",
      tipo: "fact",
      keywords: ["otro-tema"],
    });
    expect(r.duplicados_posibles.length).toBeGreaterThanOrEqual(1);
  });
});

describe("M3/M4: update_record", () => {
  it("no-op real: sin cambios no toca updated_at ni re-vectoriza", async () => {
    const r = await service.remember({
      texto: "texto estable",
      tipo: "fact",
      keywords: ["a"],
    });
    const antes = await store.pg.query<{ updated_at: Date; emb: string }>(
      "SELECT updated_at, embedding::text AS emb FROM records WHERE id = $1",
      [r.id],
    );
    const upd = await service.updateRecord({
      id: r.id,
      texto: "texto estable",
      tipo: "fact",
      keywords: ["a"],
    });
    expect(upd.changed).toBe(false);
    const despues = await store.pg.query<{ updated_at: Date; emb: string }>(
      "SELECT updated_at, embedding::text AS emb FROM records WHERE id = $1",
      [r.id],
    );
    expect(despues.rows[0].updated_at.getTime()).toBe(
      antes.rows[0].updated_at.getTime(),
    );
    expect(despues.rows[0].emb).toBe(antes.rows[0].emb);
  });

  it("cambio solo de metadata funciona aunque el provider no matchee config", async () => {
    const r = await service.remember({
      texto: "texto original",
      tipo: "fact",
    });
    // Desalinear la config (M4: no debe exigirse si no se vectoriza).
    await setConfig(store.pg, "embedding", {
      model_id: "otro-modelo",
      dim: 384,
    });
    const upd = await service.updateRecord({
      id: r.id,
      keywords: ["nuevo"],
    });
    expect(upd.changed).toBe(true);
  });
});

describe("M5: identidad anonymous", () => {
  it("sin agent_id, created_by y actor de auditoría son 'anonymous'", async () => {
    const r = await service.remember({
      texto: "dato anónimo",
      tipo: "fact",
    });
    const rec = await store.pg.query<{ created_by: string }>(
      "SELECT created_by FROM records WHERE id = $1",
      [r.id],
    );
    expect(rec.rows[0].created_by).toBe("anonymous");
    const audit = await store.pg.query<{ actor: string }>(
      "SELECT actor FROM record_state_changes WHERE record_id = $1",
      [r.id],
    );
    expect(audit.rows[0].actor).toBe("anonymous");
  });
});

describe("A2/A3: fuente y source", () => {
  it("remember persiste fuente en records.source", async () => {
    const r = await service.remember({
      texto: "dato con origen",
      tipo: "fact",
      fuente: "https://ejemplo.com/docs",
    });
    const rec = await store.pg.query<{ source: string }>(
      "SELECT source FROM records WHERE id = $1",
      [r.id],
    );
    expect(rec.rows[0].source).toBe("https://ejemplo.com/docs");
  });

  it("capture separa source (tipo) de origin (origen libre)", async () => {
    const r = await service.capture({
      texto: "hallazgo",
      fuente: "sesion-xyz",
      source: "session",
    });
    const raw = await store.pg.query<{ source: string; origin: string }>(
      "SELECT source, origin FROM raw_entries WHERE id = $1",
      [r.id],
    );
    expect(raw.rows[0]).toEqual({ source: "session", origin: "sesion-xyz" });
  });

  it("capture rechaza source inválido", async () => {
    await expect(
      service.capture({
        texto: "x",
        // @ts-expect-error para probar el runtime
        source: "twitter",
      }),
    ).rejects.toMatchObject({ code: "validation" });
  });
});

describe("M6: validación dura de config", () => {
  it("rechaza dim no entera", async () => {
    await setConfig(store.pg, "embedding", {
      model_id: "fake-model",
      dim: 384.5,
    });
    const result = await validateConfig(store.pg);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("dim"))).toBe(true);
  });

  it("rechaza thresholds invertidos", async () => {
    await setConfig(store.pg, "decision", {
      provider: "jev",
      url: "",
      thresholds: { high: 0.4, low: 0.6 },
    });
    const result = await validateConfig(store.pg);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("thresholds"))).toBe(true);
  });

  it("rechaza dedupe con candidate > remember", async () => {
    await setConfig(store.pg, "dedupe", {
      remember_threshold: 0.5,
      candidate_threshold: 0.9,
    });
    const result = await validateConfig(store.pg);
    expect(result.ok).toBe(false);
  });
});

describe("A1 residual: datos legacy sin sello de índice", () => {
  it("validateConfig falla si hay datos vectorizados y index_meta vacío", async () => {
    // Insertar datos como si hubieran sido importados por SQL (sin
    // pasar por el servicio, que sellaría index_meta).
    const vec384 = "[" + Array.from({ length: 384 }, (_, i) => (i % 10) * 0.1).join(",") + "]";
    await store.pg.query(
      `INSERT INTO records (id, type, text, embedding)
       VALUES ($1, 'fact', 'legacy', $2::vector)`,
      [crypto.randomUUID(), vec384],
    );
    const result = await validateConfig(store.pg);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("sin sello de índice"))).toBe(true);
  });

  it("remember falla loud sobre datos legacy en vez de sellar encima", async () => {
    const vec384 = "[" + Array.from({ length: 384 }, (_, i) => (i % 10) * 0.1).join(",") + "]";
    await store.pg.query(
      `INSERT INTO records (id, type, text, embedding)
       VALUES ($1, 'fact', 'legacy', $2::vector)`,
      [crypto.randomUUID(), vec384],
    );
    await expect(
      service.remember({ texto: "dato nuevo", tipo: "fact" }),
    ).rejects.toMatchObject({ code: "embedding_mismatch" });
  });

  it("DB vacía sin index_meta NO falla (la primera escritura sella)", async () => {
    const result = await validateConfig(store.pg);
    expect(result.ok, result.errors.join("; ")).toBe(true);
    await service.remember({ texto: "primera escritura", tipo: "fact" });
    const meta = await store.pg.query<{ model_id: string }>(
      "SELECT model_id FROM index_meta WHERE id = 1",
    );
    expect(meta.rows[0].model_id).toBe("fake-model");
  });
});

describe("A4: transaccionalidad", () => {
  it("remember falla entero si la auditoría falla (no queda record huérfano)", async () => {
    // Forzar fallo en el insert de auditoría con un constraint imposible:
    // actor NULL viola NOT NULL... lo simulamos bloqueando la tabla de
    // auditoría dentro de la transacción con un trigger de test.
    await store.pg.exec(`
      CREATE FUNCTION fail_audit() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'audit bloqueado'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_audit BEFORE INSERT ON record_state_changes
      FOR EACH ROW EXECUTE FUNCTION fail_audit();
    `);
    await expect(
      service.remember({ texto: "x", tipo: "fact" }),
    ).rejects.toThrow(/audit bloqueado/);

    await store.pg.exec("DROP TRIGGER trg_fail_audit ON record_state_changes");

    // Rollback verificado: no quedó el record.
    const recs = await store.pg.query("SELECT count(*)::int AS n FROM records");
    expect(recs.rows[0].n).toBe(0);
  });
});

