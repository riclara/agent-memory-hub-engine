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
): Promise<string> {
  const id = crypto.randomUUID();
  const [vec] = await provider.embed([text]);
  await store.pg.query(
    `INSERT INTO records (id, type, state, text, keywords, embedding, created_by)
     VALUES ($1, 'fact', $2, $3, ARRAY['k'], $4, 'test')`,
    [id, state, text, vecToSql(vec)],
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
