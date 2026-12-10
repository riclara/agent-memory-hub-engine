// `amh reindex` — cambio de modelo de embeddings con migración de dimensión.
//
// Por qué esto necesita tests propios: es la operación más destructiva del
// sistema (vacía TODOS los vectores para poder cambiar el tipo de columna).
// Lo que se fija:
// 1. el DDL cambia la dimensión y recrea los índices HNSW;
// 2. el re-embebido es REANUDABLE: un corte deja las filas en NULL y volver a
//    correr continúa donde quedó (nunca re-embebe lo hecho);
// 3. el sello (`index_meta` + `config.embedding`) se actualiza AL FINAL, así
//    ninguna escritura puede mezclar modelos a mitad de camino;
// 4. los raws archivados (text vacío) no se inventan: se reportan;
// 5. `--dry-run` no escribe nada.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, getConfig, setConfig } from "../src/config.js";
import { currentDim, reindexEmbeddings } from "../src/db/reindex.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-reindex-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

const vec384 = () => `[${Array.from({ length: 384 }, () => 0.01).join(",")}]`;

async function sembrar(): Promise<void> {
  await store.pg.query(
    `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
     VALUES (gen_random_uuid(),'fact','learning','record uno','{}',$1::vector,'t'),
            (gen_random_uuid(),'fact','learning','record dos','{}',$1::vector,'t')`,
    [vec384()],
  );
  await store.pg.query(
    `INSERT INTO raw_entries (id, agent_id, source, text, embedding)
     VALUES (gen_random_uuid(),'t','x','raw con texto',$1::vector),
            (gen_random_uuid(),'t','x','',$1::vector)`,
    [vec384()],
  );
  await store.pg.query(
    `INSERT INTO topic_tracks (id, title, summary, narrative, embedding)
     VALUES (gen_random_uuid(),'t','s','n',$1::vector)`,
    [vec384()],
  );
}

/** Provider de 1024d que cuenta cuántos textos embebió. */
class Provider1024 extends FakeEmbeddingProvider {
  llamadas = 0;
  override async embed(texts: string[]): Promise<Float32Array[]> {
    this.llamadas += texts.length;
    const base = await super.embed(texts);
    // Re-expandir a 1024 dimensiones.
    return base.map((v) => {
      const out = new Float32Array(1024);
      out.set(v.subarray(0, Math.min(v.length, 1024)));
      return out;
    });
  }
}

describe("reindex: migración de dimensión", () => {
  it("cambia la columna, recrea índices y re-embebe todo", async () => {
    await sembrar();
    expect(await currentDim(store.pg)).toBe(384);
    const provider = new Provider1024("fake-1024", 1024);
    const r = await reindexEmbeddings(store.pg, provider);

    expect(r.dimensionChanged).toBe(true);
    expect(r.indexesRecreated).toBe(true);
    expect(await currentDim(store.pg)).toBe(1024);
    expect(r.records.hechos).toBe(2);
    expect(r.raws.hechos).toBe(1); // el raw archivado (text '') se saltea
    expect(r.raws.archivados).toBe(1);
    expect(r.tracks.hechos).toBe(1);

    // Índices HNSW presentes y con la dimensión nueva.
    const idx = await store.pg.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE indexname IN ('rec_vec_idx','raw_vec_idx')",
    );
    expect(idx.rows).toHaveLength(2);
    const dims = await store.pg.query<{ dim: number }>(
      `SELECT a.atttypmod AS dim FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
       WHERE c.relname='records' AND a.attname='embedding'`,
    );
    expect(dims.rows[0].dim).toBe(1024);
  });

  it("sella el índice al final (modelo y config quedan alineados)", async () => {
    await sembrar();
    await reindexEmbeddings(store.pg, new Provider1024("fake-1024", 1024));
    const meta = await store.pg.query<{ model_id: string; dim: number }>(
      "SELECT model_id, dim FROM index_meta WHERE id = 1",
    );
    expect(meta.rows[0]).toEqual({ model_id: "fake-1024", dim: 1024 });
    expect(await getConfig(store.pg, "embedding")).toEqual({
      model_id: "fake-1024",
      dim: 1024,
    });
  });

  it("el sello hace merge: conserva provider/url/etc y limpia embedding_next", async () => {
    await sembrar();
    await setConfig(store.pg, "embedding", {
      model_id: "fake-model",
      dim: 384,
      provider: "http",
      url: "http://gpu-host:4000/v1",
      api_key: "sk-test",
      timeout_ms: 5000,
      max_chars: 8000,
      fallback_local: true,
      vectorize_batch: 5,
      vectorize_interval_ms: 300000,
      embedding_next: { model_id: "fake-1024", dim: 1024 },
    });
    await reindexEmbeddings(store.pg, new Provider1024("fake-1024", 1024));
    expect(await getConfig(store.pg, "embedding")).toEqual({
      // modelo y dimensión actualizados al destino…
      model_id: "fake-1024",
      dim: 1024,
      // …el resto de la config sobrevive (si no, el hub arrancaría local).
      provider: "http",
      url: "http://gpu-host:4000/v1",
      api_key: "sk-test",
      timeout_ms: 5000,
      max_chars: 8000,
      fallback_local: true,
      vectorize_batch: 5,
      vectorize_interval_ms: 300000,
      // …y el cambio aplazado ya no está pendiente.
    });
  });

  it("es reanudable: un corte deja NULLs y la segunda corrida continúa", async () => {
    await sembrar();
    // "Corte": hacemos el DDL y re-embebemos sólo un record.
    const provider = new Provider1024("fake-1024", 1024);
    await store.pg.query("DROP INDEX IF EXISTS rec_vec_idx");
    await store.pg.query("ALTER TABLE records ALTER COLUMN embedding DROP NOT NULL");
    await store.pg.query("UPDATE records SET embedding = NULL");
    await store.pg.query("ALTER TABLE records ALTER COLUMN embedding TYPE vector(1024)");
    const uno = await store.pg.query<{ id: string }>("SELECT id FROM records LIMIT 1");
    const [vec] = await provider.embed(["record uno"]);
    await store.pg.query("UPDATE records SET embedding = $2::vector WHERE id = $1", [
      uno.rows[0].id,
      `[${Array.from(vec).join(",")}]`,
    ]);

    // Segunda corrida: sólo debe embeber lo que quedó en NULL.
    const r = await reindexEmbeddings(store.pg, provider);
    expect(r.records.pendientes).toBe(1);
    expect(r.records.hechos).toBe(1);
    const nulos = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM records WHERE embedding IS NULL",
    );
    expect(nulos.rows[0].n).toBe(0);
    const dims = await store.pg.query<{ dim: number }>(
      `SELECT a.atttypmod AS dim FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
       WHERE c.relname='records' AND a.attname='embedding'`,
    );
    expect(dims.rows[0].dim).toBe(1024);
  });

  it("--dry-run reporta sin escribir", async () => {
    await sembrar();
    const provider = new Provider1024("fake-1024", 1024);
    const r = await reindexEmbeddings(store.pg, provider, { dryRun: true });
    expect(r.dimensionChanged).toBe(true);
    expect(provider.llamadas).toBe(0);
    expect(await currentDim(store.pg)).toBe(384);
    expect(r.records.pendientes).toBe(0); // todavía tienen vector de 384
  });

  it("sin cambio de dimensión no toca el esquema, sólo rellena NULLs", async () => {
    await sembrar();
    await store.pg.query(
      "ALTER TABLE records ALTER COLUMN embedding DROP NOT NULL",
    );
    await store.pg.query(
      "UPDATE records SET embedding = NULL WHERE text = 'record dos'",
    );
    const provider = new FakeEmbeddingProvider("fake-model", 384);
    const r = await reindexEmbeddings(store.pg, provider);
    expect(r.dimensionChanged).toBe(false);
    expect(r.indexesRecreated).toBe(false);
    expect(r.records.hechos).toBe(1);
  });
});

describe("reindex: presupuesto de memoria", () => {
  it("default de lote chico (8) y --limit corta en tandas", async () => {
    await sembrar();
    const provider = new Provider1024("fake-1024", 1024);
    // 2 records + 1 raw + 1 track: con limit=1 sólo procesa una fila por tabla.
    const r = await reindexEmbeddings(store.pg, provider, { limit: 1 });
    expect(r.records.hechos).toBe(1);
    expect(r.raws.hechos).toBe(1);
    expect(r.tracks.hechos).toBe(1);
    const nulos = await store.pg.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM records WHERE embedding IS NULL",
    );
    expect(nulos.rows[0].n).toBe(1); // quedó una para la próxima tanda
  });
});
