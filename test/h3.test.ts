// 3f: test de INTEGRACIÓN — usa el modelo real y cache compartido en
// /tmp (la primera corrida descarga; requiere red). Los tests
// herméticos de las escrituras están en review-fixes.test.ts (fake).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import type { EmbeddingProvider } from "../src/embeddings/index.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { ToolError } from "../src/memory/errors.js";
import {
  sharedRealProvider,
  REAL_MODEL_ID,
  REAL_MODEL_DIM,
} from "./helpers/real-model.js";

let dataDir: string;
let store: Store;
let provider: EmbeddingProvider;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-h3-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  // ensureDefaults siembra el default de producción (bge-m3/1024), pero el
  // provider real de este test es MiniLM/384: alinear la config o
  // assertEmbedding tira embedding_mismatch (mismo patrón que los tests fake
  // con fake-model/384).
  await setConfig(store.pg, "embedding", {
    model_id: REAL_MODEL_ID,
    dim: REAL_MODEL_DIM,
  });
  // Singleton: el pipeline ONNX se carga una vez por proceso, no por test.
  provider = sharedRealProvider();
  service = new MemoryService(PgMemoryRepository.fromStore(store.pg), provider);
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("H3: remember", () => {
  it("crea record en estado learning con vector, tsv y auditoría", async () => {
    const svc = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      provider,
      "pi",
    );
    const r = await svc.remember({
      texto: "El hub usa PGlite como storage embebido",
      tipo: "decision",
      keywords: ["pglite", "storage"],
    });
    expect(r.estado).toBe("learning");
    expect(r.tipo).toBe("decision");

    const rec = await store.pg.query<{
      state: string;
      dim: number;
      has_tsv: boolean;
      keywords: string[];
    }>(
      `SELECT state, vector_dims(embedding) AS dim,
              (tsv IS NOT NULL) AS has_tsv, keywords
       FROM records WHERE id = $1`,
      [r.id],
    );
    expect(rec.rows[0].state).toBe("learning");
    expect(rec.rows[0].dim).toBe(384);
    expect(rec.rows[0].has_tsv).toBe(true);
    expect(rec.rows[0].keywords).toEqual(["pglite", "storage"]);

    const audit = await store.pg.query<{ from: string | null; to: string }>(
      "SELECT from_state AS from, to_state AS to FROM record_state_changes WHERE record_id = $1",
      [r.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toEqual({ from: null, to: "learning" });
  });

  it("rechaza texto vacío y tipo inválido (validation)", async () => {
    await expect(
      service.remember({ texto: "  ", tipo: "fact" }),
    ).rejects.toThrow(ToolError);
    await expect(
      service.remember({ texto: "x", tipo: "chisme" }),
    ).rejects.toThrow(/tipo inválido/);
  });

  it("dedupe lite: casi-duplicado se reporta por similitud pura (aunque las keywords difieran)", async () => {
    const primero = await service.remember({
      texto: "El proyecto agent-memory-hub usa PGlite con pgvector como storage",
      tipo: "decision",
      keywords: ["pglite", "pgvector"],
    });
    const segundo = await service.remember({
      texto: "El proyecto agent-memory-hub usa PGlite con pgvector como almacenamiento",
      tipo: "decision",
      keywords: ["pglite", "pgvector"],
    });
    expect(segundo.id).not.toBe(primero.id);
    expect(segundo.duplicados_posibles.length).toBeGreaterThanOrEqual(1);
    const dup = segundo.duplicados_posibles[0];
    expect(dup.id).toBe(primero.id);
    expect(dup.similitud).toBeGreaterThanOrEqual(0.92);

    // Recalibrado dic 2026: ya NO se exige solape de keywords (el doble
    // filtro nunca disparaba con paráfrasis reales). El dedupe es
    // similitud pura: keywords distintas con alta similitud TAMBIÉN se
    // reportan como posibles duplicados (aviso advisory).
    const tercero = await service.remember({
      texto: "El proyecto agent-memory-hub usa PGlite con pgvector como persistencia",
      tipo: "decision",
      keywords: ["otra-cosa"],
    });
    expect(tercero.duplicados_posibles.length).toBeGreaterThanOrEqual(1);
    expect(
      tercero.duplicados_posibles.some((d) => d.id === primero.id),
    ).toBe(true);
  });

  it("textos disimiles no generan duplicados", async () => {
    await service.remember({
      texto: "La capital de Francia es París",
      tipo: "fact",
      keywords: ["paris"],
    });
    const r = await service.remember({
      texto: "El pipeline de deployment usa GitHub Actions",
      tipo: "fact",
      keywords: ["deploy"],
    });
    expect(r.duplicados_posibles).toHaveLength(0);
  });
});

describe("H3: capture", () => {
  it("escribe raw con metadatos opcionales y no crea records", async () => {
    const svc = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      provider,
      "claude",
    );
    const r = await svc.capture({
      texto: "hallazgo suelto de la sesión de hoy",
      fuente: "sesion-2026-12-05",
      session_id: "s1",
    });
    expect(r.capa).toBe("raw");

    const raw = await store.pg.query<{ agent_id: string; session_id: string; source: string; origin: string }>(
      "SELECT agent_id, session_id, source, origin FROM raw_entries WHERE id = $1",
      [r.id],
    );
    expect(raw.rows[0]).toEqual({
      agent_id: "claude",
      session_id: "s1",
      source: "capture",
      origin: "sesion-2026-12-05",
    });

    const recs = await store.pg.query("SELECT count(*)::int AS n FROM records");
    expect(recs.rows[0].n).toBe(0);
  });

  it("rechaza texto vacío", async () => {
    await expect(
      service.capture({ texto: "" }),
    ).rejects.toThrow(/vacío/);
  });
});

describe("H3: update_record", () => {
  it("re-vectoriza al cambiar texto y no toca el estado", async () => {
    const r = await service.remember({
      texto: "texto original",
      tipo: "fact",
    });
    const antes = await store.pg.query<{ emb: string; state: string }>(
      "SELECT embedding::text AS emb, state FROM records WHERE id = $1",
      [r.id],
    );

    const upd = await service.updateRecord({
      id: r.id,
      texto: "texto completamente distinto sobre otro tema",
      tipo: "decision",
      keywords: ["nuevo"],
    });

    const despues = await store.pg.query<{ emb: string; state: string; type: string; keywords: string[] }>(
      "SELECT embedding::text AS emb, state, type, keywords FROM records WHERE id = $1",
      [r.id],
    );
    expect(despues.rows[0].emb).not.toBe(antes.rows[0].emb);
    expect(despues.rows[0].state).toBe("learning"); // estado intacto
    expect(despues.rows[0].type).toBe("decision");
    expect(despues.rows[0].keywords).toEqual(["nuevo"]);
    expect(upd.updated_at).toBeInstanceOf(Date);
  });

  it("cambiar solo keywords no re-vectoriza", async () => {
    const r = await service.remember({
      texto: "texto estable",
      tipo: "fact",
      keywords: ["a"],
    });
    const antes = await store.pg.query<{ emb: string }>(
      "SELECT embedding::text AS emb FROM records WHERE id = $1",
      [r.id],
    );
    await service.updateRecord({ id: r.id, keywords: ["b"] });
    const despues = await store.pg.query<{ emb: string }>(
      "SELECT embedding::text AS emb FROM records WHERE id = $1",
      [r.id],
    );
    expect(despues.rows[0].emb).toBe(antes.rows[0].emb);
  });

  it("id inexistente → not_found; texto vacío → validation", async () => {
    await expect(
      service.updateRecord({ id: "00000000-0000-0000-0000-000000000000" }),
    ).rejects.toMatchObject({ code: "not_found" });

    const r = await service.remember({ texto: "x", tipo: "fact" });
    await expect(
      service.updateRecord({ id: r.id, texto: " " }),
    ).rejects.toMatchObject({ code: "validation" });
  });
});