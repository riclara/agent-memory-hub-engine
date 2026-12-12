// Gap 2.6 (dic 2026): el retrieve de-prioriza `disputed` sin excluirlo.
// Antes solo se excluía `debunked`; un `disputed` con score alto podía quedar
// arriba de un record válido. Ahora se penaliza (×0.5) en el orden, pero el
// record sigue visible (puede ser el único que habla del tema).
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
import { isValidTransition } from "../src/memory/types.js";

let dataDir: string;
let store: Store;
let provider: FakeEmbeddingProvider;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-validity-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  // Sellar el índice (D4/A1): los INSERT directos no pasan por sealIndexMeta.
  await store.pg.query(
    `INSERT INTO index_meta (id, model_id, dim) VALUES (1, 'fake-model', 384)
     ON CONFLICT (id) DO UPDATE SET model_id = EXCLUDED.model_id, dim = EXCLUDED.dim`,
  );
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
  extra: { tValid?: string; tInvalid?: string | null } = {},
): Promise<string> {
  const id = crypto.randomUUID();
  const [vec] = await provider.embed([text]);
  await store.pg.query(
    `INSERT INTO records
       (id, type, state, text, keywords, embedding, created_by, t_valid, t_invalid)
     VALUES ($1, 'fact', $2, $3, ARRAY['k'], $4, 'test',
             COALESCE($5::timestamptz, now()), $6::timestamptz)`,
    [id, state, text, vecToSql(vec), extra.tValid ?? null, extra.tInvalid ?? null],
  );
  return id;
}

describe("gap 2.6: retrieve consciente de validez (disputed de-priorizado)", () => {
  it("con score empatado, el record disputed queda debajo del válido", async () => {
    // Mismo texto → mismo embedding y mismo tsv → mismo score RRF.
    const texto = "el deploy de producción usa la región us-east-1";
    const valido = await insertRecord(texto, "learning");
    const disputed = await insertRecord(texto, "disputed");

    const res = await service.search({ query: texto, limite: 10 });
    const ids = res.hits.map((h) => h.id);
    expect(ids).toContain(valido);
    expect(ids).toContain(disputed); // NO se excluye
    expect(ids.indexOf(valido)).toBeLessThan(ids.indexOf(disputed));
  });

  it("un disputed muy relevante sigue visible (no se filtra)", async () => {
    const disputed = await insertRecord(
      "la tierra es plana según fulano de tal",
      "disputed",
    );
    const res = await service.search({ query: "tierra plana", limite: 10 });
    expect(res.hits.map((h) => h.id)).toContain(disputed);
  });

  it("sin disputed, el orden por score no cambia (no regresión)", async () => {
    const a = await insertRecord("litellm modelos proxy gateway");
    const b = await insertRecord("receta de pan casero con harina");
    const res = await service.search({ query: "litellm modelos", limite: 10 });
    const ids = res.hits.map((h) => h.id);
    // El match léxico/vectorial de `a` debe ir antes que `b`.
    expect(ids.indexOf(a)).toBeLessThan(ids.indexOf(b));
  });
});

describe("gap 2.3: `superseded` (viejo) ≠ `debunked` (falso)", () => {
  it("el retrieve default excluye superseded; con filtro explícito aparece", async () => {
    const vigente = await insertRecord("el límite es 64k", "learning");
    const viejo = await insertRecord("el límite es 64k", "superseded");

    const porDefecto = await service.search({ query: "límite 64k", limite: 10 });
    const ids = porDefecto.hits.map((h) => h.id);
    expect(ids).toContain(vigente);
    expect(ids).not.toContain(viejo);

    const historico = await service.search({
      query: "límite 64k",
      limite: 10,
      estados: ["superseded"],
    });
    expect(historico.hits.map((h) => h.id)).toContain(viejo);
  });

  it("la matriz de transiciones permite llegar a superseded y salir de él", () => {
    expect(isValidTransition("learning", "superseded")).toBe(true);
    expect(isValidTransition("verified", "superseded")).toBe(true);
    // Reactivar un superseded (si el nuevo resultó falso) es válido.
    expect(isValidTransition("superseded", "verified")).toBe(true);
    expect(isValidTransition("superseded", "debunked")).toBe(true);
    // Corrección de «falso» a «viejo» permitida.
    expect(isValidTransition("debunked", "superseded")).toBe(true);
  });
});

describe("gap 2.3 fase 2: retrieve temporal (asOf / event-time)", () => {
  it("asOf devuelve lo válido en ese instante (incluye superseded de entonces)", async () => {
    // El hecho «X» fue verdadero de enero a junio; desde junio rige «Y».
    const viejo = await insertRecord("la playlist es Morning Mix", "superseded", {
      tValid: "2026-01-01T00:00:00Z",
      tInvalid: "2026-06-01T00:00:00Z",
    });
    const nuevo = await insertRecord("la playlist es Focus 2026", "learning", {
      tValid: "2026-06-01T00:00:00Z",
    });

    // En marzo regía el viejo; el nuevo todavía no existía.
    const marzo = await service.search({
      query: "playlist Morning Mix Focus",
      limite: 10,
      asOf: "2026-03-01T00:00:00Z",
    });
    const idsMarzo = marzo.hits.map((h) => h.id);
    expect(idsMarzo).toContain(viejo);
    expect(idsMarzo).not.toContain(nuevo);

    // En septiembre rige el nuevo; el viejo ya no.
    const sept = await service.search({
      query: "playlist Morning Mix Focus",
      limite: 10,
      asOf: "2026-09-01T00:00:00Z",
    });
    const idsSept = sept.hits.map((h) => h.id);
    expect(idsSept).toContain(nuevo);
    expect(idsSept).not.toContain(viejo);

    // Sin asOf: solo vigentes (el superseded no aparece).
    const ahora = await service.search({ query: "playlist Morning Mix Focus", limite: 10 });
    const idsAhora = ahora.hits.map((h) => h.id);
    expect(idsAhora).toContain(nuevo);
    expect(idsAhora).not.toContain(viejo);
  });

  it("asOf inválido → validation", async () => {
    await expect(
      service.search({ query: "x", asOf: "no-es-fecha" }),
    ).rejects.toMatchObject({ code: "validation" });
  });
});
