// P2-10 (QA dic2026): FTS sin acentos — migración 006 (tsv_fold +
// unaccent) y queries plegadas. TDD: estos tests fallan sobre main
// (no existe tsv_fold ni amh_unaccent) y pasan con 006.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import type { EmbeddingProvider } from "../src/embeddings/provider.js";
import { vecToSql } from "../src/memory/types.js";

/** Vector unitario arbitrario para inserts directos (embedding NOT NULL). */
function dummyVec(): string {
  const v = new Float32Array(384);
  v[0] = 1;
  return vecToSql(v);
}

let dataDir: string;
let store: Store;

/**
 * Provider ortogonal: cada texto distinto recibe un vector de base
 * distinto → similitud 0 entre query y records. Así la rama vectorial
 * no matchea nada (piso 0.3) y todo hit sale de FTS. Sirve para
 * probar que el match es puramente textual (P2-10).
 */
class OrthogonalEmbeddingProvider implements EmbeddingProvider {
  readonly modelId = "ortho-model";
  readonly dim = 384;
  private seen = new Map<string, number>();

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => {
      if (!this.seen.has(t)) this.seen.set(t, this.seen.size);
      const v = new Float32Array(this.dim);
      v[this.seen.get(t)!] = 1;
      return v;
    });
  }
}

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-5b-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("P2-10: migración 006 (unaccent + tsv_fold)", () => {
  it("amh_unaccent pliega acentos y es IMMUTABLE", async () => {
    const r = await store.pg.query<{ ok: boolean }>(
      "SELECT amh_unaccent('página') = 'pagina' AS ok",
    );
    expect(r.rows[0].ok).toBe(true);
    // unaccent no baja mayúsculas (las reglas mapean Á→A, Ñ→N).
    const r2 = await store.pg.query<{ ok: boolean }>(
      "SELECT amh_unaccent('año') = 'ano' AND amh_unaccent('AÑO') = 'ANO' AS ok",
    );
    // ñ→n con el diccionario default: colisión documentada (año/ano).
    expect(r2.rows[0].ok).toBe(true);
    const prov = await store.pg.query<{ provolatile: string }>(
      "SELECT provolatile FROM pg_proc WHERE proname = 'amh_unaccent'",
    );
    expect(prov.rows[0].provolatile).toBe("i");
  });

  it("tsv_fold encuentra 'pagina' en texto con 'página' (tsv viejo no)", async () => {
    const id = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
       VALUES ($1, 'fact', 'learning',
               'Trámite de página en configuración', ARRAY['Configuración'],
               $2::vector, 'test')`,
      [id, dummyVec()],
    );

    const hitFold = await store.pg.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM records
       WHERE text = 'Trámite de página en configuración'
         AND tsv_fold @@ amh_unaccent('pagina')::tsquery`,
    );
    expect(hitFold.rows[0].n).toBe("1");

    // Keywords también plegadas.
    const hitKw = await store.pg.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM records
       WHERE tsv_fold @@ amh_unaccent('configuracion')::tsquery`,
    );
    expect(hitKw.rows[0].n).toBe("1");

    // El tsv viejo (con acentos) NO matchea 'pagina'.
    const hitOld = await store.pg.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM records
       WHERE text = 'Trámite de página en configuración'
         AND tsv @@ 'pagina'::tsquery`,
    );
    expect(hitOld.rows[0].n).toBe("0");
    // ...y el tsv viejo sí matchea su propia forma acentuada (rollback).
    const hitOldAccent = await store.pg.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM records
       WHERE text = 'Trámite de página en configuración'
         AND tsv @@ 'página'::tsquery`,
    );
    expect(hitOldAccent.rows[0].n).toBe("1");
  });

  it("tsv y sus índices siguen existiendo (rollback seguro hasta 007)", async () => {
    const idx = await store.pg.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`,
    );
    const names = idx.rows.map((r) => r.indexname);
    for (const expected of [
      "rec_tsv_idx",
      "raw_tsv_idx",
      "rec_tsv_fold_idx",
      "raw_tsv_fold_idx",
    ]) {
      expect(names, `índice ${expected}`).toContain(expected);
    }
    const cols = await store.pg.query<{ column_name: string }>(
      `SELECT table_name || '.' || column_name AS column_name
       FROM information_schema.columns
       WHERE column_name = 'tsv_fold' AND table_schema = 'public'`,
    );
    const tables = cols.rows.map((r) => r.column_name).sort();
    expect(tables).toEqual(["raw_entries.tsv_fold", "records.tsv_fold"]);
  });
});

describe("P2-10: service.search con acentos (FTS-only)", () => {
  let service: MemoryService;
  const provider = new OrthogonalEmbeddingProvider();

  beforeEach(async () => {
    await setConfig(store.pg, "embedding", {
      model_id: "ortho-model",
      dim: 384,
    });
    service = new MemoryService(
      PgMemoryRepository.fromStore(store.pg),
      provider,
    );
  });

  async function insertRecord(text: string): Promise<string> {
    const id = crypto.randomUUID();
    const [vec] = await provider.embed([text]);
    await store.pg.query(
      `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
       VALUES ($1, 'fact', 'learning', $2, $3, $4::vector, 'test')`,
      [id, text, ["k"], vecToSql(vec)],
    );
    await store.pg.query(
      `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'ortho-model', 384)
       ON CONFLICT (id) DO NOTHING`,
    );
    return id;
  }

  it("'pagina' encuentra 'página' y 'PÁGINA' también (query y dato plegados)", async () => {
    const id = await insertRecord("Trámite de página en configuración");
    await insertRecord("dato sin relación abc");

    const sinAcento = await service.search({ query: "pagina" });
    expect(sinAcento.hits.map((h) => h.id)).toContain(id);

    const conAcento = await service.search({ query: "PÁGINA" });
    expect(conAcento.hits.map((h) => h.id)).toContain(id);
  });

  it("'página' (query acentuada) encuentra 'pagina' (dato sin acento)", async () => {
    const id = await insertRecord("pagina web del sistema");
    const res = await service.search({ query: "página" });
    expect(res.hits.map((h) => h.id)).toContain(id);
  });

  it("capa raw: 'pagina' encuentra raw con 'página'", async () => {
    const cap = await service.capture({
      texto: "el usuario hizo clic en la página principal",
    });
    const res = await service.search({ query: "pagina", capa: "raw" });
    expect(res.hits.map((h) => h.id)).toContain(cap.id);
  });

  it("ñ→n: 'año' encuentra 'ano' (colisión documentada del diccionario)", async () => {
    const id = await insertRecord("el año fiscal cierra en marzo");
    const res = await service.search({ query: "ano" });
    expect(res.hits.map((h) => h.id)).toContain(id);
    const inverse = await service.search({ query: "año" });
    expect(inverse.hits.map((h) => h.id)).toContain(id);
  });

  it("regresión: match exacto de keyword ('csrf', '405') sigue entrando", async () => {
    const idCsrf = await insertRecord("el middleware valida el csrf token");
    const idHttp = await insertRecord("el endpoint devolvió 405 method not allowed");
    const csrf = await service.search({ query: "csrf" });
    expect(csrf.hits.map((h) => h.id)).toContain(idCsrf);
    const m405 = await service.search({ query: "405" });
    expect(m405.hits.map((h) => h.id)).toContain(idHttp);
  });

  it("regresión: 'que' (stopword-only) sigue devolviendo []", async () => {
    await insertRecord("que onda con esto");
    const res = await service.search({ query: "que" });
    expect(res.hits).toEqual([]);
  });
});
