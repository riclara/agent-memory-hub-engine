// Vectorización incremental ("goteo"): records primero, raws al final.
//
// Por qué: con un modelo caro (bge-m3) vectorizar 3.700 raws son horas, pero
// lo que usa la búsqueda son los records (decenas). El orden importa: el hub
// tiene que quedar usable ya, y los raws completarse de a poco en background.
//
// Se fija: prioridad de tablas, `limit` como presupuesto total, idempotencia
// (lo hecho no se repite), progreso derivado del esquema (`embedding IS NULL`)
// y que un raw sin texto (archivado) no cuente como pendiente.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { vectorStats, vectorizePending } from "../src/memory/vectorize.js";
import {
  getVectorProgress,
  resetVectorProgress,
} from "../src/memory/vector-progress.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let provider: FakeEmbeddingProvider;

beforeEach(async () => {
  // El progreso de vectorización es un singleton de proceso: limpio por test.
  resetVectorProgress();
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-vec-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  provider = new FakeEmbeddingProvider("fake-model", 384);
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** Inserta filas SIN vector (embedding NULL) en las tres tablas. */
async function sembrar(opts: { records: number; raws: number; tracks: number }) {
  await store.pg.query("ALTER TABLE records ALTER COLUMN embedding DROP NOT NULL");
  await store.pg.query("ALTER TABLE raw_entries ALTER COLUMN embedding DROP NOT NULL");
  for (let i = 0; i < opts.records; i += 1) {
    await store.pg.query(
      `INSERT INTO records (id, type, state, text, keywords, created_by)
       VALUES (gen_random_uuid(),'fact','learning',$1,'{}','t')`,
      [`record ${i}`],
    );
  }
  for (let i = 0; i < opts.raws; i += 1) {
    await store.pg.query(
      `INSERT INTO raw_entries (id, agent_id, source, text) VALUES (gen_random_uuid(),'t','x',$1)`,
      [`raw ${i}`],
    );
  }
  for (let i = 0; i < opts.tracks; i += 1) {
    await store.pg.query(
      `INSERT INTO topic_tracks (id, title, summary, narrative) VALUES (gen_random_uuid(),'t','s',$1)`,
      [`track ${i}`],
    );
  }
}

describe("vectorizePending", () => {
  it("prioriza records y tracks antes que los raws", async () => {
    await sembrar({ records: 2, raws: 10, tracks: 1 });
    const r = await vectorizePending(store.pg, provider, { limit: 3 });
    // Presupuesto 3: se gasta en 2 records + 1 track; los raws esperan.
    expect(r.hechos).toEqual({ records: 2, tracks: 1, raws: 0 });
    expect(r.restantes).toBe(10);
    const st = await vectorStats(store.pg);
    expect(st.records.pending).toBe(0);
    expect(st.tracks.pending).toBe(0);
    expect(st.raws.pending).toBe(10);
  });

  it("el limit es un presupuesto TOTAL, no por tabla", async () => {
    await sembrar({ records: 5, raws: 5, tracks: 5 });
    const r = await vectorizePending(store.pg, provider, { limit: 4 });
    const total = r.hechos.records + r.hechos.tracks + r.hechos.raws;
    expect(total).toBe(4);
  });

  it("es idempotente: la segunda tanda sigue donde quedó", async () => {
    await sembrar({ records: 1, raws: 6, tracks: 0 });
    const a = await vectorizePending(store.pg, provider, { limit: 3 });
    const b = await vectorizePending(store.pg, provider, { limit: 3 });
    expect(a.hechos.records + a.hechos.raws).toBe(3);
    expect(b.hechos.records).toBe(0); // el record ya estaba
    expect(b.hechos.raws).toBe(3);
    expect(b.restantes).toBe(1);
    const c = await vectorizePending(store.pg, provider, { limit: 3 });
    expect(c.restantes).toBe(0);
  });

  it("la validación de config tolera filas sin vector (pendientes)", async () => {
    // Regresión: `vector_dims(NULL)` es NULL y la validación comparaba
    // `null !== dim`, así que el hub se negaba a arrancar con el goteo a
    // medio camino ("La data usa vectores de dim null").
    await sembrar({ records: 1, raws: 2, tracks: 0 });
    const { validateConfig } = await import("../src/config.js");
    const antes = await validateConfig(store.pg);
    expect(antes.errors.filter((e) => e.includes("dim null"))).toEqual([]);
    // Un vectorizado y el resto pendientes: sigue siendo válido.
    await vectorizePending(store.pg, provider, { limit: 1 });
    const despues = await validateConfig(store.pg);
    expect(despues.errors.filter((e) => e.includes("vectores de dim"))).toEqual([]);
  });

  it("publica el progreso vivo y cierra la tanda al terminar", async () => {
    await sembrar({ records: 2, raws: 1, tracks: 0 });
    const r = await vectorizePending(store.pg, provider, {
      limit: 10,
      pendingBefore: 3,
    });
    const p = getVectorProgress();
    expect(p.active).toBe(false);
    expect(p.hechos).toBe(r.hechos.records + r.hechos.tracks + r.hechos.raws);
    expect(p.alEmpezar).toBe(3);
    expect(p.error).toBeNull();
  });

  it("un fallo de embed queda como error y NO deja el indicador en activo", async () => {
    await sembrar({ records: 1, raws: 0, tracks: 0 });
    const roto = {
      modelId: "fake-model",
      dim: 384,
      embed: async (): Promise<Float32Array[]> => {
        throw new Error("servidor caído");
      },
    };
    await expect(vectorizePending(store.pg, roto, {})).rejects.toThrow(
      "servidor caído",
    );
    const p = getVectorProgress();
    expect(p.active).toBe(false);
    expect(p.error).toContain("servidor caído");
  });

  it("un raw archivado (texto vacío) no cuenta como pendiente", async () => {
    await store.pg.query("ALTER TABLE raw_entries ALTER COLUMN embedding DROP NOT NULL");
    await store.pg.query(
      `INSERT INTO raw_entries (id, agent_id, source, text) VALUES (gen_random_uuid(),'t','x','')`,
    );
    const st = await vectorStats(store.pg);
    expect(st.raws.pending).toBe(0);
    expect(st.pending).toBe(0);
  });
});
