// 010: segunda rama de texto con stemming inglés.
//
// Por qué existe: medido en LoCoMo (`docs/bench.md`), la rama `simple` no hace
// stemming y perdía coincidencias reales del inglés ("moved" no matcheaba
// "move"). Lo que fija este test:
// - con stemming, la consulta en infinitivo encuentra la conjugación;
// - la rama `simple` (con unaccent) NO se rompe: el hub es bilingüe y el
//   español tiene que seguir andando igual que antes;
// - una consulta de puras stopwords no explota con el stemmer (tsquery vacía
//   es error de sintaxis: por eso el builder devuelve un lexema imposible).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Store } from "../src/db/store.js";
import { openTestStore } from "./helpers/store-template.js";
import { ensureDefaults, setConfig } from "../src/config.js";
import { MemoryService, PgMemoryRepository } from "../src/memory/index.js";
import { buildFtsTsqueryEn } from "../src/memory/repository.js";
import { FakeEmbeddingProvider } from "./helpers/fake-embedding.js";

let dataDir: string;
let store: Store;
let service: MemoryService;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "amh-fts-en-"));
  store = await openTestStore(dataDir);
  await ensureDefaults(store.pg);
  await setConfig(store.pg, "embedding", { model_id: "fake-model", dim: 384 });
  service = new MemoryService(
    PgMemoryRepository.fromStore(store.pg),
    new FakeEmbeddingProvider("fake-model", 384),
  );
});

afterEach(async () => {
  await store.close();
  await rm(dataDir, { recursive: true, force: true });
});

describe("rama de texto con stemming inglés", () => {
  it("el infinitivo encuentra la conjugación (sin stemming no)", async () => {
    // Los embeddings fake no aportan semántica: si aparece, es por texto.
    await service.remember({
      texto: "Caroline moved to Berlin in June for work",
      tipo: "event",
    });
    const hit = await service.search({ query: "when did she move", limite: 3 });
    expect(hit.hits.map((h) => h.texto)).toContain(
      "Caroline moved to Berlin in June for work",
    );
  });

  it("el lemma también a la inversa (plural → singular)", async () => {
    await service.remember({
      texto: "She studies architecture at the university",
      tipo: "fact",
    });
    const hit = await service.search({ query: "study", limite: 3 });
    expect(hit.hits.length).toBeGreaterThan(0);
  });

  it("el español sigue funcionando por la rama simple (acentos incluidos)", async () => {
    await service.remember({
      texto: "Decisión: el curador usa umbrales de confianza",
      tipo: "decision",
    });
    // Sin acento encuentra con acento: eso lo hace `simple` + unaccent.
    const hit = await service.search({ query: "decision umbrales", limite: 3 });
    expect(hit.hits.length).toBeGreaterThan(0);
    expect(hit.hits[0].texto).toContain("umbrales");
  });

  it("una consulta de puras stopwords no rompe el stemmer", async () => {
    // `to_tsquery('english', '')` es error de sintaxis: el builder tiene que
    // devolver algo válido aunque no haya tokens de contenido.
    expect(buildFtsTsqueryEn("the of and")).toBe("zzzsinmatchzzz");
    expect(buildFtsTsqueryEn("move")).toBe("move");
    expect(buildFtsTsqueryEn("Move  to, BERLIN!")).toBe("move | berlin");
    const hit = await service.search({ query: "the of and", limite: 3 });
    expect(hit.hits).toEqual([]);
  });
});
