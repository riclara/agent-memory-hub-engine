// H4 hermético (fake embeddings, sin red): mecánica de lecturas —
// filtros de estado, D9 (disputed trae la otra cara), `get` completo,
// capa raw y capa narrativa (tracks/profile).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";
import { vecToSql } from "../src/memory/types.js";

let dataDir: string;
let store: Store;
let provider: FakeEmbeddingProvider;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-h4-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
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

async function insertRecord(
  text: string,
  state = "learning",
  type = "fact",
): Promise<string> {
  const id = crypto.randomUUID();
  const [vec] = await provider.embed([text]);
  await store.pg.query(
    `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::vector, 'test')`,
    [id, type, state, text, ["k"], vecToSql(vec)],
  );
  // Sellar el índice como lo haría una escritura real (A1): sin esto,
  // search correctly rechaza datos "legacy" sin sello.
  await store.pg.query(
    `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'fake-model', 384)
     ON CONFLICT (id) DO NOTHING`,
  );
  return id;
}

describe("H4: search híbrido", () => {
  it("encuentra por FTS y por vector (RRF fusiona ambas ramas)", async () => {
    const idA = await insertRecord("zorse qat dhake malki fi l-layl");
    const idB = await insertRecord("dato completamente distinto xyz");
    // Query que matchea FTS de A (rama kw): A debe rankear arriba de B.
    const res = await service.search({ query: "zorse qat" });
    const ids = res.hits.map((h) => h.id);
    expect(ids).toContain(idA);
    expect(res.hits[0].id).toBe(idA); // fusion RRF: A gana en ambas ramas
    const scoreA = res.hits.find((h) => h.id === idA)!.score;
    const scoreB = res.hits.find((h) => h.id === idB)?.score ?? 0;
    expect(scoreA).toBeGreaterThan(scoreB);
    const hit = res.hits.find((h) => h.id === idA)!;
    expect(hit.capa).toBe("records");
    expect(hit.tipo).toBe("fact");
    expect(hit.estado).toBe("learning");
    expect(hit.score).toBeGreaterThan(0);
  });

  it("debunked excluido por defecto; incluido con filtro explícito", async () => {
    const ok = await insertRecord("memoria visible normal");
    const abajo = await insertRecord("memoria visible normal", "debunked");
    // Mismo texto → ambas ramas las rankean; el filtro de estado decide.
    const porDefecto = await service.search({ query: "memoria visible normal" });
    const ids = porDefecto.hits.map((h) => h.id);
    expect(ids).toContain(ok);
    expect(ids).not.toContain(abajo);

    const explicito = await service.search({
      query: "memoria visible normal",
      estados: ["debunked"],
    });
    expect(explicito.hits.map((h) => h.id)).toEqual([abajo]);
  });

  it("hit disputed trae la otra cara en relaciones (D9)", async () => {
    const cara1 = await insertRecord("la tierra es plana según fulano", "disputed");
    const cara2 = await insertRecord("la tierra es esférica segun mengano", "verified");
    await store.pg.query(
      `INSERT INTO record_relations (id, from_id, to_id, kind)
       VALUES ($1, $2, $3, 'contradicts')`,
      [crypto.randomUUID(), cara1, cara2],
    );
    const res = await service.search({ query: "tierra" });
    const hit = res.hits.find((h) => h.id === cara1);
    expect(hit).toBeDefined();
    expect(hit!.estado).toBe("disputed");
    expect(hit!.relaciones).toHaveLength(1);
    expect(hit!.relaciones[0]).toMatchObject({
      kind: "contradicts",
      id: cara2,
      estado: "verified",
    });
  });

  it("capa raw devuelve evidencia cruda sin tipo/estado (fallback Hex)", async () => {
    const cap = await service.capture({ texto: "volcado crudo de sesión" });
    const res = await service.search({ query: "volcado crudo", capa: "raw" });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]).toMatchObject({
      id: cap.id,
      capa: "raw",
      tipo: null,
      estado: null,
    });
  });

  it("capa all fusiona records y raw", async () => {
    const rec = await insertRecord("record curado hola");
    const cap = await service.capture({ texto: "raw también hola" });
    const res = await service.search({ query: "hola", capa: "all" });
    const capas = res.hits.map((h) => h.capa).sort();
    expect(capas).toEqual(["raw", "records"]);
    expect(res.hits.map((h) => h.id)).toContain(rec);
    expect(res.hits.map((h) => h.id)).toContain(cap.id);
  });

  it("filtro por tipo aplica solo a records", async () => {
    await insertRecord("decision tomada hoy", "learning", "decision");
    await insertRecord("fact observable hoy", "learning", "fact");
    const res = await service.search({ query: "hoy", tipos: ["decision"] });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0].tipo).toBe("decision");
  });

  it("capa all: grafo primero — raw solo rellena slots sobrantes (M1/D10)", async () => {
    const rec = await insertRecord("record curado hola");
    const cap1 = await service.capture({ texto: "raw también hola uno" });
    const cap2 = await service.capture({ texto: "raw también hola dos" });
    // Con limite=2 y 1 record: solo entra 1 raw (el relleno), y el
    // record va primero sin importar scores.
    const res = await service.search({ query: "hola", capa: "all", limite: 2 });
    expect(res.hits).toHaveLength(2);
    expect(res.hits[0]).toMatchObject({ id: rec, capa: "records" });
    expect(res.hits[1].capa).toBe("raw");
    expect([cap1.id, cap2.id]).toContain(res.hits[1].id);
    // Con limite >= records, raw completa hasta el limite.
    const resAll = await service.search({ query: "hola", capa: "all", limite: 10 });
    expect(resAll.hits[0].id).toBe(rec);
    expect(resAll.hits.filter((h) => h.capa === "records")).toHaveLength(1);
    expect(resAll.hits.filter((h) => h.capa === "raw")).toHaveLength(2);
  });

  it("piso de relevancia: consulta fuera de dominio devuelve [] (no basura con score)", async () => {
    // Fake provider: similitud vectorial 0.26 (< 0.30) y sin match FTS.
    await insertRecord("dato completamente distinto xyz");
    const res = await service.search({ query: "zorse qat" });
    expect(res.hits).toEqual([]);
  });

  it("piso solo aplica a la rama vectorial: match FTS exacto entra aunque la similitud sea baja", async () => {
    // Fake provider: similitud 0.28 (< 0.30) pero el texto contiene
    // el término de la consulta → la rama kw lo rescata.
    const id = await insertRecord(
      "El usuario corre LiteLLM proxy en localhost:4000",
    );
    const res = await service.search({ query: "litellm modelos" });
    expect(res.hits.map((h) => h.id)).toContain(id);
    // 5d (C5): el hit viene SOLO de la rama FTS (el vec está bajo el piso).
    expect(res.hits.find((h) => h.id === id)!.origen).toBe("fts");
  });

  it("DB vacía: search no explota", async () => {
    const res = await service.search({ query: "lo que sea" });
    expect(res.hits).toEqual([]);
  });

  it("limite=50 aceptado; 0 y 51 rechazados", async () => {
    await insertRecord("item de prueba");
    await expect(
      service.search({ query: "item", limite: 50 }),
    ).resolves.toBeDefined();
    await expect(
      service.search({ query: "item", limite: 0 }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.search({ query: "item", limite: 51 }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("filtros tipos + estados combinados", async () => {
    const d1 = await insertRecord("decision uno contexto", "learning", "decision");
    const d2 = await insertRecord("decision dos contexto", "debunked", "decision");
    await insertRecord("fact contexto", "learning", "fact");
    const res = await service.search({
      query: "contexto",
      tipos: ["decision"],
      estados: ["learning"],
    });
    expect(res.hits.map((h) => h.id)).toEqual([d1]);
    expect(res.hits.map((h) => h.id)).not.toContain(d2);
  });

  it("valida query, capa, tipos, estados y limite", async () => {
    await expect(service.search({ query: "" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      service.search({ query: "x", capa: "otra" as "records" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.search({ query: "x", tipos: ["noipe"] }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.search({ query: "x", estados: ["noipe"] }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      service.search({ query: "x", limite: 51 }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("respeta limite", async () => {
    for (let i = 0; i < 5; i++) {
      await insertRecord(`item numero ${i} de la coleccion`);
    }
    const res = await service.search({ query: "item", limite: 2 });
    expect(res.hits).toHaveLength(2);
  });
});

describe("H4: get", () => {
  it("incluye evidencia raw, relaciones, historial de estados y feedback", async () => {
    const cap = await service.capture({ texto: "fuente primaria del hecho" });
    const rec = await insertRecord("hecho documentado");
    const otro = await insertRecord("hecho relacionado", "verified");
    await store.pg.query(
      `INSERT INTO record_sources (record_id, raw_id) VALUES ($1, $2)`,
      [rec, cap.id],
    );
    await store.pg.query(
      `INSERT INTO record_relations (id, from_id, to_id, kind)
       VALUES ($1, $2, $3, 'supports')`,
      [crypto.randomUUID(), otro, rec],
    );
    await store.pg.query(
      `INSERT INTO record_state_changes (id, record_id, from_state, to_state, actor, justification, created_at)
       VALUES ($1, $2, NULL, 'learning', 'pi', 'alta', '2026-01-01T00:00:00Z'),
              ($3, $2, 'learning', 'backed', 'curator', 'evidencia', '2026-01-02T00:00:00Z')`,
      [crypto.randomUUID(), rec, crypto.randomUUID()],
    );
    await store.pg.query(
      `INSERT INTO feedback (id, record_id, verdict, agent_id)
       VALUES ($1, $2, 'useful', 'pi'),
              ($3, $2, 'useful', 'claude'),
              ($4, $2, 'contradicts', 'gemini')`,
      [
        crypto.randomUUID(),
        rec,
        crypto.randomUUID(),
        crypto.randomUUID(),
      ],
    );

    const detail = await service.get(rec);
    expect(detail.tipo).toBe("fact");
    expect(detail.estado).toBe("learning");
    expect(detail.evidencia).toHaveLength(1);
    expect(detail.evidencia[0]).toMatchObject({
      rawId: cap.id,
      texto: "fuente primaria del hecho",
    });
    expect(detail.relaciones).toHaveLength(1);
    expect(detail.relaciones[0]).toMatchObject({
      kind: "supports",
      id: otro,
      tipo: "fact",
      estado: "verified",
    });
    expect(detail.historialEstados).toHaveLength(2);
    expect(detail.historialEstados[0]).toMatchObject({
      de: null,
      a: "learning",
      actor: "pi",
    });
    expect(detail.historialEstados[1]).toMatchObject({
      de: "learning",
      a: "backed",
      actor: "curator",
    });
    expect(detail.feedbackResumen).toEqual({ useful: 2, contradicts: 1 });
  });

  it("record sin evidencia/relaciones/historial → vacíos y ceros", async () => {
    const rec = await insertRecord("record aislado");
    const detail = await service.get(rec);
    expect(detail.evidencia).toEqual([]);
    expect(detail.relaciones).toEqual([]);
    expect(detail.historialEstados).toEqual([]);
    expect(detail.feedbackResumen).toEqual({ useful: 0, contradicts: 0 });
  });

  it("record inexistente → not_found", async () => {
    await expect(service.get(crypto.randomUUID())).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("H4: read y list_tracks", () => {
  it("read track con evidencia; read profile; list_tracks", async () => {
    const rec = await insertRecord("hecho del track");
    const trackId = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO topic_tracks (id, title, summary, narrative)
       VALUES ($1, 'Arquitectura', 'Resumen del track', '# Narrativa markdown')`,
      [trackId],
    );
    await store.pg.query(
      `INSERT INTO track_evidence (track_id, record_id) VALUES ($1, $2)`,
      [trackId, rec],
    );
    await store.pg.query(
      `INSERT INTO profile (id, content, version) VALUES (1, '# Perfil', 3)`,
    );

    const tracks = await service.listTracks();
    expect(tracks.tracks).toHaveLength(1);
    expect(tracks.tracks[0]).toMatchObject({ id: trackId, titulo: "Arquitectura" });

    const track = await service.read({ destino: "track", id: trackId });
    expect(track).toMatchObject({
      destino: "track",
      id: trackId,
      titulo: "Arquitectura",
      narrativa: "# Narrativa markdown",
    });
    if (track.destino === "track") {
      expect(track.evidencia).toEqual([
        { recordId: rec, tipo: "fact", estado: "learning" },
      ]);
    }

    const profile = await service.read({ destino: "profile" });
    expect(profile).toMatchObject({
      destino: "profile",
      version: 3,
      contenido: "# Perfil",
    });
  });

  it("track inexistente y profile inexistente → not_found", async () => {
    await expect(
      service.read({ destino: "track", id: crypto.randomUUID() }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(service.read({ destino: "profile" })).rejects.toMatchObject({
      code: "not_found",
    });
  });

  it("list_tracks vacío → lista vacía", async () => {
    const res = await service.listTracks();
    expect(res.tracks).toEqual([]);
  });

  it("read track sin id → validation", async () => {
    await expect(service.read({ destino: "track" })).rejects.toMatchObject({
      code: "validation",
    });
  });
});
// =====================================================================
// Regresiones del QA adversarial dic 2026 (Paso 3d).
// =====================================================================

describe("H4 fix QA dic2026: P2-9 stopword-only y P2-7 desempate", () => {
  async function insertRecordWith(
    text: string,
    embedding: Float32Array,
    updatedAt: string,
  ): Promise<string> {
    const id = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO records (id, type, state, text, keywords, embedding, created_by, updated_at)
       VALUES ($1, 'fact', 'learning', $2, '{}', $3::vector, 'test', $4)`,
      [id, text, vecToSql(embedding), updatedAt],
    );
    await store.pg.query(
      `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'fake-model', 384)
       ON CONFLICT (id) DO NOTHING`,
    );
    return id;
  }

  it("P2-9: query stopword-only devuelve [] (no degrada a vector-only)", async () => {
    // Un record cuyo texto ES la stopword: con el provider fake la rama
    // vector lo matchea exacto → antes del fix la query "que" devolvía
    // basura vector-only. Debe devolver [].
    await insertRecord("que");
    const res = await service.search({ query: "que" });
    expect(res.hits).toEqual([]);
  });

  it("P2-9: 'no' (no es stopword) sigue devolviendo", async () => {
    await insertRecord("no me gusta");
    const res = await service.search({ query: "no" });
    expect(res.hits.length).toBeGreaterThan(0);
  });

  it("P2-7: el orden es determinista entre corridas idénticas", async () => {
    // Historia: este test construía un EMPATE exacto de score RRF con ranks
    // cruzados (A: vec r=1, kw r=2 · B: kw r=1, vec r=2 → ambos 1/61+1/62).
    // Con la rama de texto en inglés (migración 010) hay TRES listas y con dos
    // records el empate ya no es construible (los ranks quedan {1,1,2} vs
    // {1,2,2}). Lo que el `ORDER BY` final tiene que garantizar —y lo que se
    // verifica acá— es que búsquedas idénticas devuelvan el MISMO orden, sin
    // importar los empates internos de cada rama.
    const [vecAlpha] = await provider.embed(["alpha"]);
    const [vecMix] = await provider.embed(["alpha beta"]);
    const idA = await insertRecordWith(
      "alpha beta gamma",
      vecAlpha,
      "2026-01-01T00:00:00Z",
    );
    const idB = await insertRecordWith(
      "alpha alpha",
      vecMix,
      "2026-06-01T00:00:00Z",
    );

    const orders: string[][] = [];
    const scores: number[][] = [];
    for (let i = 0; i < 10; i++) {
      const res = await service.search({ query: "alpha", limite: 10 });
      expect(res.hits).toHaveLength(2);
      orders.push(res.hits.map((h) => h.id));
      scores.push(res.hits.map((h) => h.score));
    }
    for (const o of orders) expect(o).toEqual(orders[0]);
    for (const sc of scores) expect(sc).toEqual(scores[0]);
    // El más relevante primero: B repite 'alpha' y matchea mejor.
    expect(orders[0]).toEqual([idB, idA]);
  });
});

// =====================================================================
// 5d (C3/C5): `config.search` (piso configurable + max_vector_only) y
// `origen` por hit. Vectores con coseno EXACTO respecto de la query
// (Gram-Schmidt sobre el fake provider) → mecánica determinista.
// =====================================================================

/** Vector unitario con coseno `cos` respecto de `base` (otro no paralelo). */
function vecWithCosine(
  base: Float32Array,
  other: Float32Array,
  cos: number,
): Float32Array {
  let dot = 0;
  for (let i = 0; i < base.length; i++) dot += base[i] * other[i];
  const orth = new Float32Array(base.length);
  let norm = 0;
  for (let i = 0; i < base.length; i++) {
    orth[i] = other[i] - dot * base[i];
    norm += orth[i] * orth[i];
  }
  norm = Math.sqrt(norm) || 1;
  const s = Math.sqrt(Math.max(0, 1 - cos * cos));
  const v = new Float32Array(base.length);
  for (let i = 0; i < v.length; i++) {
    v[i] = cos * base[i] + (s / norm) * orth[i];
  }
  let n2 = 0;
  for (let i = 0; i < v.length; i++) n2 += v[i] * v[i];
  n2 = Math.sqrt(n2) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n2;
  return v;
}

describe("H4 5d: config.search + origen", () => {
  const QUERY = "zorse qat";

  /** Query + 3 "otros" no paralelos para Gram-Schmidt. */
  async function setup(): Promise<{
    qVec: Float32Array;
    others: Float32Array[];
  }> {
    const [qVec] = await provider.embed([QUERY]);
    const others: Float32Array[] = [];
    for (const t of ["alpha", "bravo charlie delta", "epsilon zeta theta kappa"]) {
      const [v] = await provider.embed([t]);
      others.push(v);
    }
    return { qVec, others };
  }

  async function insertRecordVec(
    text: string,
    embedding: Float32Array,
  ): Promise<string> {
    const id = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
       VALUES ($1, 'fact', 'learning', $2, '{}', $3::vector, 'test')`,
      [id, text, vecToSql(embedding)],
    );
    await store.pg.query(
      `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'fake-model', 384)
       ON CONFLICT (id) DO NOTHING`,
    );
    return id;
  }

  async function insertRawVec(
    text: string,
    embedding: Float32Array,
  ): Promise<string> {
    const id = crypto.randomUUID();
    await store.pg.query(
      `INSERT INTO raw_entries (id, text, embedding, source)
       VALUES ($1, $2, $3::vector, 'test')`,
      [id, text, vecToSql(embedding)],
    );
    await store.pg.query(
      `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'fake-model', 384)
       ON CONFLICT (id) DO NOTHING`,
    );
    return id;
  }

  it("default intacto (piso 0.3, sin max_vector_only): mismos ids/scores + origen", async () => {
    const { qVec, others } = await setup();
    // A: match FTS (texto contiene la query) + vec sim 1.0 → r=1 en las
    // TRES ramas (vec + texto simple + texto con stemming, migración 010)
    // → score RRF 3/61, origen "ambas".
    const idA = await insertRecordVec("alpha bravo zorse qat", qVec);
    // B: vec-only sim 0.35 (≥ 0.3 entra) sin match textual → "vec", 1/62.
    const idB = await insertRecordVec(
      "delta epsilon",
      vecWithCosine(qVec, others[0], 0.35),
    );
    // C: vec-only sim 0.29 (< 0.3): el piso default lo descarta.
    await insertRecordVec("gamma zeta", vecWithCosine(qVec, others[1], 0.29));

    const res = await service.search({ query: QUERY, limite: 10 });
    expect(res.hits.map((h) => h.id)).toEqual([idA, idB]);
    expect(res.hits[0].origen).toBe("ambas");
    expect(res.hits[1].origen).toBe("vec");
    // Scores RRF exactos (k=60): fijan CUÁNTAS ramas aportaron, que es lo
    // que cambia si se agrega o se rompe una.
    expect(res.hits[0].score).toBeCloseTo(3 / 61, 10);
    expect(res.hits[1].score).toBeCloseTo(1 / 62, 10);
  });

  it("min_similarity configurable: 0.5 esconde al vec ~0.45; 0.1 lo trae de vuelta", async () => {
    const { qVec, others } = await setup();
    const idA = await insertRecordVec("alpha bravo zorse qat", qVec);
    const idD = await insertRecordVec(
      "delta epsilon",
      vecWithCosine(qVec, others[0], 0.45),
    );
    const idF = await insertRecordVec(
      "gamma zeta",
      vecWithCosine(qVec, others[1], 0.25),
    );

    await setConfig(store.pg, "search", { min_similarity: 0.5 });
    const alto = await service.search({ query: QUERY, limite: 10 });
    // D (0.45 < 0.5) y F (0.25 < 0.5) fuera; A queda (vec 1.0 + FTS).
    expect(alto.hits.map((h) => h.id)).toEqual([idA]);

    await setConfig(store.pg, "search", { min_similarity: 0.1 });
    const bajo = await service.search({ query: QUERY, limite: 10 });
    expect(bajo.hits.map((h) => h.id)).toEqual([idA, idD, idF]);
    expect(bajo.hits.find((h) => h.id === idF)!.origen).toBe("vec");
    expect(bajo.hits.find((h) => h.id === idA)!.origen).toBe("ambas");
  });

  it("max_vector_only: limita los hits solo-vector de records", async () => {
    const { qVec, others } = await setup();
    const idA = await insertRecordVec("alpha bravo zorse qat", qVec); // ambas
    const v1 = await insertRecordVec(
      "delta uno",
      vecWithCosine(qVec, others[0], 0.9),
    );
    const v2 = await insertRecordVec(
      "epsilon dos",
      vecWithCosine(qVec, others[1], 0.8),
    );
    const v3 = await insertRecordVec(
      "zeta tres",
      vecWithCosine(qVec, others[2], 0.7),
    );

    // Sin la clave: los 3 vec-only entran (comportamiento histórico).
    await setConfig(store.pg, "search", { min_similarity: 0.3 });
    const sinLimite = await service.search({ query: QUERY, limite: 10 });
    expect(sinLimite.hits.map((h) => h.id)).toEqual([idA, v1, v2, v3]);
    expect(sinLimite.hits.slice(1).map((h) => h.origen)).toEqual([
      "vec",
      "vec",
      "vec",
    ]);

    // max_vector_only: 1 → el mejor vec-only + todos los no-vec-only.
    await setConfig(store.pg, "search", {
      min_similarity: 0.3,
      max_vector_only: 1,
    });
    const uno = await service.search({ query: QUERY, limite: 10 });
    expect(uno.hits.map((h) => h.id)).toEqual([idA, v1]);

    // max_vector_only: 0 → ninguno vec-only.
    await setConfig(store.pg, "search", {
      min_similarity: 0.3,
      max_vector_only: 0,
    });
    const cero = await service.search({ query: QUERY, limite: 10 });
    expect(cero.hits.map((h) => h.id)).toEqual([idA]);
  });

  it("capa raw: origen correcto y max_vector_only aplica", async () => {
    const { qVec, others } = await setup();
    // capture con texto == query: vec sim 1.0 + match FTS → "ambas".
    const cap = await service.capture({ texto: QUERY });
    const idV1 = await insertRawVec(
      "delta epsilon",
      vecWithCosine(qVec, others[0], 0.9),
    );
    const idV2 = await insertRawVec(
      "gamma zeta",
      vecWithCosine(qVec, others[1], 0.8),
    );

    await setConfig(store.pg, "search", { min_similarity: 0.3 });
    const sinLimite = await service.search({
      query: QUERY,
      capa: "raw",
      limite: 10,
    });
    expect(sinLimite.hits.map((h) => h.id)).toEqual([cap.id, idV1, idV2]);
    expect(sinLimite.hits[0].origen).toBe("ambas");
    expect(sinLimite.hits.slice(1).map((h) => h.origen)).toEqual([
      "vec",
      "vec",
    ]);

    await setConfig(store.pg, "search", {
      min_similarity: 0.3,
      max_vector_only: 1,
    });
    const uno = await service.search({
      query: QUERY,
      capa: "raw",
      limite: 10,
    });
    expect(uno.hits.map((h) => h.id)).toEqual([cap.id, idV1]);

    await setConfig(store.pg, "search", {
      min_similarity: 0.3,
      max_vector_only: 0,
    });
    const cero = await service.search({
      query: QUERY,
      capa: "raw",
      limite: 10,
    });
    expect(cero.hits.map((h) => h.id)).toEqual([cap.id]);
  });
});
