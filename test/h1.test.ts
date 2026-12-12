import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StoreLockedError, type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import {
  ensureDefaults,
  validateConfig,
  validateSearchValue,
  setConfig,
  getConfig,
  DEFAULT_SEARCH,
} from "../src/config.js";
import { EMBED_MODEL_DIMS } from "../src/embeddings/index.js";
import {
  CURATOR_MAX_TIMEOUT_MS,
  DEFAULT_CURATOR_TIMEOUT_MS,
} from "../src/curator/index.js";

let dataDir: string;
let store: Store | undefined;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-test-"));
});

afterEach(async () => {
  await store?.close();
  store = undefined;
  await rm(dataDir, { recursive: true, force: true });
});

describe("H1: store + migraciones", () => {
  it("crea el data dir, aplica la migración y deja el schema completo", async () => {
    store = await openTestStore(dataDir);

    const tables = await store.pg.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
    );
    const names = tables.rows.map((r) => r.tablename).sort();
    for (const expected of [
      "config",
      "jobs",
      "raw_entries",
      "records",
      "record_sources",
      "record_relations",
      "record_state_changes",
      "feedback",
      "review_items",
      "topic_tracks",
      "track_evidence",
      "profile",
      "profile_history",
      "index_meta", // 3h: identidad del índice (A1)
      "curator_state", // 004: watermark del curador (H6)
      "curator_decisions", // 005: auditoría de dictámenes (P2-8)
    ]) {
      expect(names, `tabla ${expected}`).toContain(expected);
    }

    // Enums del contrato
    const enums = await store.pg.query<{ typname: string }>(
      `SELECT t.typname FROM pg_type t JOIN pg_namespace n
       ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype = 'e'`,
    );
    const enumNames = enums.rows.map((r) => r.typname);
    for (const expected of [
      "record_type",
      "record_state",
      "job_kind",
      "job_status",
      "feedback_verdict",
      "relation_kind",
      "review_kind",
      "review_status",
    ]) {
      expect(enumNames, `enum ${expected}`).toContain(expected);
    }

    // Índices clave: HNSW vectoriales y GIN de FTS
    const indexes = await store.pg.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const idx = indexes.rows.map((r) => r.indexname);
    for (const expected of [
      "raw_vec_idx",
      "rec_vec_idx",
      "raw_tsv_idx",
      "rec_tsv_idx",
      "rec_state_idx",
      "fb_target_idx", // 003: feedback.target_record_id
      "rel_pair_kind_uniq", // 003: unicidad (from,to,kind)
      "rec_source_raw_idx", // 004: provenance inversa (raw → records)
      "curator_decisions_job_idx", // 005: auditoría por job (P2-8)
      "curator_decisions_kind_idx", // 005: auditoría por kind (P2-8)
      "rec_tsv_fold_idx", // 006: FTS sin acentos (P2-10); tsv viejo queda
      "raw_tsv_fold_idx", // 006: FTS sin acentos (P2-10)
    ]) {
      expect(idx, `índice ${expected}`).toContain(expected);
    }

    // Columnas de la migración 003 (review H5).
    const cols = await store.pg.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public'
         AND ((table_name = 'feedback' AND column_name = 'target_record_id')
          OR (table_name = 'review_items' AND column_name = 'resolution_note'))`,
    );
    const colNames = cols.rows.map((r) => r.column_name);
    expect(colNames).toContain("target_record_id");
    expect(colNames).toContain("resolution_note");

    // Migración registrada e idempotente: una fila por archivo .sql
    // (dinámico: no hardcodear la cantidad de migraciones).
    const migDir = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../src/db/migrations",
    );
    const esperadas = readdirSync(migDir).filter((f) =>
      f.endsWith(".sql"),
    ).length;
    const mig = await store.pg.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM schema_migrations",
    );
    expect(mig.rows[0].count).toBe(String(esperadas));
  });

  it("detecta un data dir ocupado por otro proceso vivo (lock, D2)", async () => {
    // Simular lock con el pid actual (vivo).
    await writeFile(path.join(dataDir, "hub.lock"), String(process.pid));
    await expect(openTestStore(dataDir)).rejects.toThrow(StoreLockedError);
  });

  it("reclama un lock huérfano (pid muerto)", async () => {
    // Un pid muy alto casi seguro muerto.
    await writeFile(path.join(dataDir, "hub.lock"), "4294967");
    store = await openTestStore(dataDir);
    expect(store).toBeDefined();
  });
});

describe("H1: config (D4)", () => {
  it("ensureDefaults siembra las 7 claves sin pisar existentes", async () => {
    store = await openTestStore(dataDir);
    await setConfig(store.pg, "server", { host: "0.0.0.0", port: 9999, token: "t" });
    await ensureDefaults(store.pg);

    const server = await getConfig(store.pg, "server");
    expect(server).toEqual({ host: "0.0.0.0", port: 9999, token: "t" });
    const embedding = await getConfig(store.pg, "embedding");
    // Default desde dic 2026: bge-m3 (1024d), medido mejor en el corpus real.
    expect(embedding).toMatchObject({
      model_id: "bge-m3",
      dim: EMBED_MODEL_DIMS["bge-m3"],
    });
    // 5d (C3): las DBs existentes reciben `search` al arrancar sin migración.
    const search = await getConfig(store.pg, "search");
    // El default sembrado incluye el rerank (apagado): así `amh config get`
    // lo muestra y el usuario descubre que existe.
    expect(search).toEqual({
      min_similarity: 0.3,
      rerank: {
        enabled: false,
        model_id: "ms-marco-MiniLM-L-6-v2",
        candidates: 20,
      },
      // Gap 2.7: decaimiento suave, off por defecto.
      recency_weight: 0,
    });
    expect(DEFAULT_SEARCH.min_similarity).toBe(0.3);
  });

  it("validateConfig pasa con defaults", async () => {
    store = await openTestStore(dataDir);
    await ensureDefaults(store.pg);
    const result = await validateConfig(store.pg);
    expect(result.ok, result.errors.join("; ")).toBe(true);
  });

  // P2 post-fix H8: `server.maxSessions` es configurable (opcional) sin
  // recompilar; ausente usa el default del handler. Se valida el rango.
  it("server.maxSessions: opcional, entero 1-1000; fuera de rango falla", async () => {
    store = await openTestStore(dataDir);
    await ensureDefaults(store.pg);

    await setConfig(store.pg, "server", {
      host: "127.0.0.1",
      port: 8787,
      token: null,
      maxSessions: 5,
    });
    let result = await validateConfig(store.pg);
    expect(result.ok, result.errors.join("; ")).toBe(true);

    for (const bad of [0, -1, 1001, 2.5, "5"]) {
      await setConfig(store.pg, "server", {
        host: "127.0.0.1",
        port: 8787,
        token: null,
        maxSessions: bad,
      });
      result = await validateConfig(store.pg);
      expect(result.ok, `maxSessions=${String(bad)} debería fallar`).toBe(false);
      expect(result.errors.some((e) => e.includes("maxSessions"))).toBe(true);
    }
  });

  // Deuda de escala: `curator.timeout_ms` (ms; 0 = sin timeout).
  // Default 30 min: antes era 0 y un provider lento dejaba la corrida sin
  // techo. Opcional: ausente = DEFAULT_CURATOR_TIMEOUT_MS.
  it("curator.timeout_ms: opcional, entero 0..CURATOR_MAX_TIMEOUT_MS; fuera de rango falla", async () => {
    store = await openTestStore(dataDir);
    await ensureDefaults(store.pg);

    // Default: 30 min (finito) y válido.
    const def = await getConfig(store.pg, "curator");
    expect(def).toMatchObject({ timeout_ms: DEFAULT_CURATOR_TIMEOUT_MS });
    expect(DEFAULT_CURATOR_TIMEOUT_MS).toBe(30 * 60 * 1000);
    let result = await validateConfig(store.pg);
    expect(result.ok, result.errors.join("; ")).toBe(true);

    // Valores válidos.
    for (const ok of [0, 1, 60_000, CURATOR_MAX_TIMEOUT_MS]) {
      await setConfig(store.pg, "curator", { url: "", model: "", timeout_ms: ok });
      result = await validateConfig(store.pg);
      expect(result.ok, `timeout_ms=${String(ok)} debería pasar`).toBe(true);
    }

    // Fuera de rango / no enteros.
    for (const bad of [-1, 1.5, CURATOR_MAX_TIMEOUT_MS + 1, "60000"]) {
      await setConfig(store.pg, "curator", { url: "", model: "", timeout_ms: bad });
      result = await validateConfig(store.pg);
      expect(result.ok, `timeout_ms=${String(bad)} debería fallar`).toBe(false);
      expect(result.errors.some((e) => e.includes("timeout_ms"))).toBe(true);
    }

    // Ausente (config antigua sin el campo) = válido, se trata como el
    // default finito (no como 0).
    await setConfig(store.pg, "curator", { url: "", model: "" });
    result = await validateConfig(store.pg);
    expect(result.ok, result.errors.join("; ")).toBe(true);
  });

  it("validateConfig falla ruidoso si falta config.embedding", async () => {
    store = await openTestStore(dataDir);
    await ensureDefaults(store.pg);
    await store.pg.query("DELETE FROM config WHERE key = 'embedding'");
    const result = await validateConfig(store.pg);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("embedding"))).toBe(true);
  });

  it("validateConfig falla si la data vectorizada no matchea la dim de config (D4)", async () => {
    store = await openTestStore(dataDir);
    await ensureDefaults(store.pg);

    // Insertar un record con vector válido de 384 dims.
    const vec384 = "[" + Array.from({ length: 384 }, (_, i) => (i % 10) * 0.1).join(",") + "]";
    await store.pg.query(
      `INSERT INTO records (id, type, text, embedding)
       VALUES (gen_random_uuid(), 'fact', 'x', $1::vector)`,
      [vec384],
    );

    // Config pasa a declarar otra dimensión (como tras cambiar de modelo).
    await setConfig(store.pg, "embedding", {
      model_id: "otro-modelo",
      dim: 768,
    });
    const result = await validateConfig(store.pg);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("(D4)"))).toBe(true);
  });
});
// 5d (C3/C5): `config.search` — piso configurable de la rama vectorial
// y límite opcional de hits solo-vector.
describe("H1: config.search (5d)", () => {
  it("validateSearchValue acepta formas válidas", () => {
    expect(validateSearchValue({ min_similarity: 0.28 })).toEqual([]);
    expect(validateSearchValue({ min_similarity: 0.3, max_vector_only: 0 })).toEqual([]);
    expect(validateSearchValue({ min_similarity: 0.3, max_vector_only: 5 })).toEqual([]);
    // max_vector_only ausente/null = sin límite.
    expect(validateSearchValue({ min_similarity: 1, max_vector_only: null })).toEqual([]);
  });

  it("validateSearchValue rechaza inválidos", () => {
    // min_similarity fuera de (0,1] o no numérico.
    for (const bad of [
      { min_similarity: 0 },
      { min_similarity: 1.1 },
      { min_similarity: "0.3" },
      { min_similarity: NaN },
      {},
    ]) {
      expect(validateSearchValue(bad).length, JSON.stringify(bad)).toBeGreaterThan(0);
    }
    // max_vector_only: entero >= 0 o se omite.
    for (const bad of [
      { min_similarity: 0.3, max_vector_only: -1 },
      { min_similarity: 0.3, max_vector_only: 1.5 },
      { min_similarity: 0.3, max_vector_only: "5" },
    ]) {
      expect(validateSearchValue(bad).length, JSON.stringify(bad)).toBeGreaterThan(0);
    }
    // No-objeto / array.
    expect(validateSearchValue(null).length).toBeGreaterThan(0);
    expect(validateSearchValue([0.3]).length).toBeGreaterThan(0);
    expect(validateSearchValue("search").length).toBeGreaterThan(0);
    // Claves desconocidas (typos).
    expect(validateSearchValue({ min_similary: 0.3 }).length).toBeGreaterThan(0);
  });

  it("validateConfig: la clave search inválida falla; con default pasa", async () => {
    store = await openTestStore(dataDir);
    await ensureDefaults(store.pg);
    const ok = await validateConfig(store.pg);
    expect(ok.ok, ok.errors.join("; ")).toBe(true);

    await setConfig(store.pg, "search", { min_similarity: 1.5 });
    const bad = await validateConfig(store.pg);
    expect(bad.ok).toBe(false);
    expect(bad.errors.some((e) => e.includes("config.search.min_similarity"))).toBe(true);
  });
});
